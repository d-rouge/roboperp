import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { InjectConnection } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { mongo, type Collection, type Connection, type Model } from "mongoose";
import type { ExecutionMode } from "../execution/execution-venue.js";
import {
  CAPITAL_ALLOCATION_MODEL, type CapitalAllocationReason, type CapitalAllocationRecord,
} from "./capital-allocation.schema.js";

export interface AllocationEpoch {
  effectiveFrom: number;
  startingBalanceUsd: number;
}

export interface AppendAllocationInput {
  startingBalanceUsd: number;
  adjustmentUsd: number;
  reason: CapitalAllocationReason;
  createdBy: CapitalAllocationRecord["createdBy"];
  note?: string | null;
  effectiveFrom?: number;
}

interface PendingAdjustment {
  adjustmentUsd: number;
  requestedAt: number;
  note?: string | null;
}

interface LatestExecution {
  balance: number;
  timestamp: number;
}

function validBalance(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER / 100;
}

/**
 * Append-only capital allocation history, one chain per ledger scope.
 *
 * Historical replay is anchored to these records: changing the process
 * `PAPER_CAPITAL_USD` after the first allocation does not rewrite old trades.
 * The controller stores a pending adjustment on the bot document; at startup
 * this service turns it into an immutable epoch anchored to the last audited
 * journal balance and clears the request.
 */
@Injectable()
export class CapitalAllocationService implements OnModuleInit {
  private readonly logger = new Logger(CapitalAllocationService.name);
  private ready = false;
  private readiness: Promise<void> | null = null;

  constructor(
    @InjectModel(CAPITAL_ALLOCATION_MODEL)
    private readonly allocations: Model<CapitalAllocationRecord>,
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.allocations.init();
  }

  private scope() {
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      market: this.config.getOrThrow<string>("MARKET"),
      mode: this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE"),
    };
  }

  private get bots(): Collection<{ _id: string; pendingCapitalAdjustment?: PendingAdjustment }> {
    if (!this.connection.db || this.connection.readyState !== 1) {
      throw new Error("Capital allocation database is unavailable");
    }
    return this.connection.db.collection("bots") as unknown as Collection<{
      _id: string; pendingCapitalAdjustment?: PendingAdjustment;
    }>;
  }

  private async findLatest(): Promise<CapitalAllocationRecord | null> {
    return this.allocations.findOne(this.scope())
      .sort({ version: -1 }).lean<CapitalAllocationRecord>().exec();
  }

  /** Ensures the chain exists and applies a pending controller adjustment once. */
  async ensureReady(): Promise<void> {
    if (this.ready) return;
    this.readiness ??= this.initialize().catch((error: unknown) => {
      // A transient database failure must not poison the chain permanently.
      this.readiness = null;
      throw error;
    });
    await this.readiness;
  }

  private async initialize(): Promise<void> {
    const latest = await this.findLatest();
    if (!latest) {
      await this.createInitial();
    } else {
      const adjusted = await this.applyPendingAdjustment(latest);
      const configured = this.config.getOrThrow<number>("PAPER_CAPITAL_USD");
      if (!adjusted && configured !== latest.startingBalanceUsd) {
        // P&L and explicit adjustments make the audited balance differ from the
        // seed setting; this is expected, not a configuration error.
        this.logger.debug(JSON.stringify({
          event: "capital_configuration_seed_only",
          configured,
          allocated: latest.startingBalanceUsd,
          version: latest.version,
        }));
      }
    }
    this.ready = true;
  }

  async list(): Promise<CapitalAllocationRecord[]> {
    await this.ensureReady();
    return this.allocations.find(this.scope())
      .sort({ version: 1 }).lean<CapitalAllocationRecord[]>().exec();
  }

  async latest(): Promise<CapitalAllocationRecord> {
    await this.ensureReady();
    const latest = await this.findLatest();
    if (!latest) throw new Error("Capital allocation chain is missing");
    return latest;
  }

  private async createInitial(): Promise<CapitalAllocationRecord> {
    const startingBalanceUsd = this.config.getOrThrow<number>("PAPER_CAPITAL_USD");
    if (!validBalance(startingBalanceUsd)) {
      throw new Error("PAPER_CAPITAL_USD must be a positive finite allocation");
    }
    const scope = this.scope();
    const record: CapitalAllocationRecord = {
      _id: [scope.botName, scope.network, scope.market, scope.mode, 1].join(":"),
      ...scope,
      version: 1,
      startingBalanceUsd,
      adjustmentUsd: startingBalanceUsd,
      reason: "initial",
      effectiveFrom: 0,
      createdAt: new Date(),
      createdBy: "bot_startup",
      note: "Initial allocation seeded from PAPER_CAPITAL_USD",
    };
    try {
      await this.allocations.collection.insertOne(record as unknown as never,
        { writeConcern: { w: "majority" } });
      // If a controller adjustment exists before the first allocation, the
      // current seed already includes it. Applying the delta again would
      // double-count the deposit.
      await this.consumePendingForSeed();
      return record;
    } catch (error) {
      if (!(error instanceof mongo.MongoServerError) || error.code !== 11000) throw error;
      const seeded = await this.allocations.findById(record._id)
        .lean<CapitalAllocationRecord>().exec();
      if (!seeded) throw new Error("Initial capital allocation disappeared after a duplicate-key write");
      return seeded;
    }
  }

  private async consumePendingForSeed(): Promise<void> {
    const scope = this.scope();
    const bot = await this.bots.findOne({ _id: scope.botName });
    const pending = bot?.pendingCapitalAdjustment;
    if (!pending) return;
    await this.bots.updateOne(
      { _id: scope.botName, "pendingCapitalAdjustment.requestedAt": pending.requestedAt },
      { $unset: { pendingCapitalAdjustment: "" } },
      { writeConcern: { w: "majority" } },
    );
    this.logger.log(JSON.stringify({
      event: "capital_pending_consumed_by_seed",
      adjustmentUsd: pending.adjustmentUsd,
    }));
  }

  /**
   * Applies the controller's requested deposit/withdrawal. The amount is
   * anchored to the last audited journal balance, never to today's settings.
   */
  private async applyPendingAdjustment(
    latest: CapitalAllocationRecord,
  ): Promise<boolean> {
    const scope = this.scope();
    const bot = await this.bots.findOne({ _id: scope.botName });
    const pending = bot?.pendingCapitalAdjustment;
    if (!pending) return false;
    if (pending.adjustmentUsd === 0) {
      // A change that was reverted before restart is not a new epoch.
      await this.bots.updateOne(
        { _id: scope.botName, "pendingCapitalAdjustment.requestedAt": pending.requestedAt },
        { $unset: { pendingCapitalAdjustment: "" } },
        { writeConcern: { w: "majority" } },
      );
      return false;
    }
    if (!Number.isFinite(pending.adjustmentUsd)
      || !Number.isSafeInteger(pending.requestedAt) || pending.requestedAt <= 0) {
      throw new Error("Pending capital adjustment is invalid");
    }
    const lastEvent = await this.connection.db!.collection<LatestExecution>("execution_events")
      .findOne(
        { botName: scope.botName, network: scope.network, market: scope.market,
          ...(scope.mode === "exchange"
            ? { $or: [{ mode: "exchange" }, { mode: { $exists: false } }] }
            : { mode: scope.mode }) },
        { sort: { timestamp: -1, _id: -1 }, projection: { _id: 0, balance: 1, timestamp: 1 } },
      );
    const auditedBalance = lastEvent?.balance ?? latest.startingBalanceUsd;
    if (!Number.isFinite(auditedBalance) || auditedBalance <= 0) {
      throw new Error("Capital adjustment cannot be anchored to a valid balance");
    }
    const startingBalanceUsd = auditedBalance + pending.adjustmentUsd;
    if (!validBalance(startingBalanceUsd)) {
      throw new Error("Capital adjustment would leave a non-positive allocation");
    }
    const version = latest.version + 1;
    const effectiveFrom = Math.max(pending.requestedAt, (lastEvent?.timestamp ?? 0) + 1);
    const record: CapitalAllocationRecord = {
      _id: [scope.botName, scope.network, scope.market, scope.mode, version].join(":"),
      ...scope,
      version,
      startingBalanceUsd,
      adjustmentUsd: pending.adjustmentUsd,
      reason: pending.adjustmentUsd > 0 ? "deposit" : "withdrawal",
      effectiveFrom,
      createdAt: new Date(),
      createdBy: "controller",
      note: pending.note ?? null,
    };
    await this.allocations.collection.insertOne(record as unknown as never,
      { writeConcern: { w: "majority" } });
    // Clear only the request that was applied; a newer request survives.
    await this.bots.updateOne(
      { _id: scope.botName, "pendingCapitalAdjustment.requestedAt": pending.requestedAt },
      { $unset: { pendingCapitalAdjustment: "" } },
      { writeConcern: { w: "majority" } },
    );
    this.logger.log(JSON.stringify({
      event: "capital_allocation_adjusted",
      version,
      adjustmentUsd: pending.adjustmentUsd,
      startingBalanceUsd,
    }));
    return true;
  }

  /** Manually appends the next immutable epoch (migration or operator tooling). */
  async append(input: AppendAllocationInput): Promise<CapitalAllocationRecord> {
    await this.ensureReady();
    const latest = await this.findLatest();
    if (!latest) throw new Error("Capital allocation chain is missing");
    if (!validBalance(input.startingBalanceUsd)) {
      throw new Error("Allocation starting balance must be positive");
    }
    if (!Number.isFinite(input.adjustmentUsd)) {
      throw new Error("Allocation adjustment must be finite");
    }
    const effectiveFrom = input.effectiveFrom ?? Date.now();
    if (!Number.isSafeInteger(effectiveFrom) || effectiveFrom < 0) {
      throw new Error("Allocation effective time is invalid");
    }
    const scope = this.scope();
    const version = latest.version + 1;
    const record: CapitalAllocationRecord = {
      _id: [scope.botName, scope.network, scope.market, scope.mode, version].join(":"),
      ...scope,
      version,
      startingBalanceUsd: input.startingBalanceUsd,
      adjustmentUsd: input.adjustmentUsd,
      reason: input.reason,
      effectiveFrom,
      createdAt: new Date(),
      createdBy: input.createdBy,
      note: input.note ?? null,
    };
    await this.allocations.collection.insertOne(record as unknown as never,
      { writeConcern: { w: "majority" } });
    return record;
  }

  /** Replay epochs sorted by effective time, not by creation order. */
  epochs(records: readonly CapitalAllocationRecord[]): AllocationEpoch[] {
    return [...records]
      .sort((left, right) => left.effectiveFrom - right.effectiveFrom || left.version - right.version)
      .map((record) => ({
        effectiveFrom: record.effectiveFrom,
        startingBalanceUsd: record.startingBalanceUsd,
      }));
  }
}
