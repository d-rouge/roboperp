import { Injectable, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { mongo, type Model } from "mongoose";
import type { ExecutionMode } from "../execution/execution-venue.js";
import { EXECUTION_INTENT_MODEL, type ExecutionIntentRecord } from "./execution-intent.schema.js";
import { UNRESOLVED_INTENT_STATES, type ExecutionIntentState } from "./types.js";

export interface PrepareIntentInput {
  signalId: string;
  market: string;
  direction: "LONG" | "SHORT";
  quantity: number;
  price: number;
  stop: number;
  target: number;
  sizeDecimals: number;
  entryClientOrderId: `0x${string}`;
  stopClientOrderId: `0x${string}`;
  targetClientOrderId: `0x${string}`;
  openedAt: number;
  epoch: number;
}

export class ExecutionIntentConflictError extends Error {
  constructor(
    readonly intentId: string,
    readonly expected: readonly ExecutionIntentState[],
    readonly actual: ExecutionIntentState,
  ) {
    super(`Execution intent ${intentId} is ${actual}; expected ${expected.join(" or ")}`);
    this.name = "ExecutionIntentConflictError";
  }
}

/**
 * Durable, pre-submission record of every entry decision.
 *
 * Exchange-critical transitions use majority-acknowledged writes. A lost write
 * acknowledgement is resolved by reading the immutable intent back, never by
 * resubmitting an order.
 */
@Injectable()
export class ExecutionIntentService implements OnModuleInit {
  constructor(
    @InjectModel(EXECUTION_INTENT_MODEL)
    private readonly intents: Model<ExecutionIntentRecord>,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.intents.init();
  }

  private scope(): { botName: string; network: "mainnet" | "testnet"; market: string; mode: ExecutionMode } {
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      market: this.config.getOrThrow<string>("MARKET"),
      mode: this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE"),
    };
  }

  intentId(signalId: string): string {
    const { botName, network, market, mode } = this.scope();
    return `${botName}:${network}:${market}:${mode}:${signalId}`;
  }

  /**
   * Creates the intent once and returns the durable record. `created` is false
   * when an identical intent already existed, which is success for a retry.
   */
  async prepare(input: PrepareIntentInput): Promise<{ intent: ExecutionIntentRecord; created: boolean }> {
    const scope = this.scope();
    const now = new Date();
    const record: ExecutionIntentRecord = {
      _id: this.intentId(input.signalId),
      ...scope,
      signalId: input.signalId,
      tradeId: input.signalId,
      direction: input.direction,
      quantity: input.quantity,
      price: input.price,
      stop: input.stop,
      target: input.target,
      sizeDecimals: input.sizeDecimals,
      entryClientOrderId: input.entryClientOrderId,
      stopClientOrderId: input.stopClientOrderId,
      targetClientOrderId: input.targetClientOrderId,
      state: "PREPARED",
      epoch: input.epoch,
      attempts: 0,
      exchangeOrderId: null,
      filledQuantity: null,
      filledPrice: null,
      filledFee: null,
      openedAt: input.openedAt,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      // The raw driver insert keeps the caller-supplied string `_id` and the
      // majority write concern; the Mongoose model type assumes ObjectId.
      await this.intents.collection.insertOne(record as unknown as never,
        { writeConcern: { w: "majority" } });
      return { intent: record, created: true };
    } catch (error) {
      if (error instanceof mongo.MongoServerError && error.code === 11000) {
        const existing = await this.read(record._id);
        if (!existing) throw new Error("Execution intent disappeared after a duplicate-key write");
        return { intent: existing, created: false };
      }
      throw error;
    }
  }

  async read(intentId: string): Promise<ExecutionIntentRecord | null> {
    return this.intents.findById(intentId).lean<ExecutionIntentRecord>().exec();
  }

  /**
   * Compare-and-set transition. A concurrent writer that already reached the
   * target state is treated as success; any other divergence is a hard fault.
   */
  async transition(
    intentId: string,
    expected: readonly ExecutionIntentState[],
    next: ExecutionIntentState,
    patch: Partial<Pick<ExecutionIntentRecord,
      "attempts" | "exchangeOrderId" | "filledQuantity" | "filledPrice" | "filledFee" | "lastError">> = {},
  ): Promise<ExecutionIntentRecord> {
    const applied = await this.intents.findOneAndUpdate(
      { _id: intentId, state: { $in: [...expected] } },
      { $set: { ...patch, state: next, updatedAt: new Date() } },
      { returnDocument: "after", writeConcern: { w: "majority" } },
    ).lean<ExecutionIntentRecord>().exec();
    if (applied) return applied;
    const current = await this.read(intentId);
    if (!current) throw new Error(`Execution intent ${intentId} is missing during a state transition`);
    if (current.state === next) return current;
    throw new ExecutionIntentConflictError(intentId, expected, current.state);
  }

  async listUnresolved(): Promise<ExecutionIntentRecord[]> {
    return this.intents.find({
      ...this.scope(),
      state: { $in: [...UNRESOLVED_INTENT_STATES] },
    }).sort({ openedAt: 1 }).lean<ExecutionIntentRecord[]>().exec();
  }

  async unresolvedSummary(): Promise<{ count: number; oldestOpenedAt: number | null }> {
    const unresolved = await this.listUnresolved();
    return {
      count: unresolved.length,
      oldestOpenedAt: unresolved.length ? unresolved[0].openedAt : null,
    };
  }

  /** True when an ambiguous submission or a hard fault is still open. */
  async hasBlockingFault(): Promise<boolean> {
    return (await this.intents.countDocuments({
      ...this.scope(),
      state: { $in: ["SUBMISSION_UNKNOWN", "RECONCILIATION_REQUIRED"] },
    }).exec()) > 0;
  }

  async findActiveForSignal(signalId: string): Promise<ExecutionIntentRecord | null> {
    const intent = await this.read(this.intentId(signalId));
    return intent && intent.state !== "CLOSED" ? intent : null;
  }
}
