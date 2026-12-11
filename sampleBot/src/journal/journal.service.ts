import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { mongo, type Model, type Types } from "mongoose";
import { pageDocuments, type Page } from "../observability/pagination.js";
import { PAPER_EVENT_MODEL } from "./journal.schema.js";
import type { JournalEvent } from "./journal.types.js";
import type { ExecutionMode } from "../execution/execution-venue.js";

// Events written before execution modes existed belong to the exchange broker.
function modeFilter(mode: ExecutionMode) {
  return mode === "exchange"
    ? { $or: [{ mode: "exchange" as const }, { mode: { $exists: false } }] }
    : { mode };
}

@Injectable()
export class JournalService implements OnModuleInit {
  private readonly logger = new Logger(JournalService.name);

  constructor(
    @InjectModel(PAPER_EVENT_MODEL) private readonly model: Model<JournalEvent>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.model.init();
    await this.dropLegacyTradeTypeIndex();
  }

  /**
   * Older deployments allowed only one event per (trade, type). Partial exits
   * append multiple REDUCE events, so that unique index must be removed before
   * the first reduction is recorded.
   */
  private async dropLegacyTradeTypeIndex(): Promise<void> {
    const name = "botName_1_network_1_mode_1_tradeId_1_type_1";
    try {
      const indexes = await this.model.collection.indexes();
      if (!indexes.some((index) => index.name === name && index.unique)) return;
      await this.model.collection.dropIndex(name);
      this.logger.warn(`Dropped legacy unique journal index ${name} to allow partial exits`);
    } catch (error) {
      // An unavailable index list is not evidence that the index is gone; the
      // append path still fails closed if the legacy constraint is enforced.
      this.logger.warn(JSON.stringify({
        event: "journal_index_migration_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async list(
    botName: string, network: "mainnet" | "testnet", mode: ExecutionMode = "exchange",
  ): Promise<JournalEvent[]> {
    return this.model.find({ botName, network, ...modeFilter(mode) })
      .sort({ timestamp: 1, _id: 1 }).lean<JournalEvent[]>().exec();
  }

  async page(
    limit: number,
    before?: Types.ObjectId,
    type?: "CLOSE",
    tradeId?: string,
    botName?: string,
    network?: "mainnet" | "testnet",
    mode?: ExecutionMode,
  ): Promise<Page<JournalEvent & { _id: Types.ObjectId }>> {
    const documents = await this.model
      .find({
        ...(before ? { _id: { $lt: before } } : {}),
        ...(type ? { type } : {}),
        ...(tradeId ? { tradeId } : {}),
        ...(botName ? { botName } : {}),
        ...(network ? { network } : {}),
        ...(mode ? modeFilter(mode) : {}),
      })
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean<(JournalEvent & { _id: Types.ObjectId })[]>()
      .exec();
    return pageDocuments(documents, limit);
  }

  async append(event: JournalEvent): Promise<void> {
    await this.model.init();
    try {
      await this.model.create(event);
    } catch (error) {
      if (error instanceof mongo.MongoServerError && error.code === 11000) {
        throw new Error(`Execution event already recorded: ${event.eventId}`, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Appends an event that may already exist after a lost write acknowledgement.
   *
   * A matching durable event is success (the retry is idempotent); a different
   * event under the same id is a hard reconciliation fault and must never be
   * overwritten.
   */
  async appendIdempotent(event: JournalEvent): Promise<void> {
    await this.model.init();
    try {
      await this.model.create(event);
    } catch (error) {
      if (!(error instanceof mongo.MongoServerError) || error.code !== 11000) throw error;
      const existing = await this.model.findOne({
        botName: event.botName,
        network: event.network,
        mode: event.mode,
        eventId: event.eventId,
      }).lean<JournalEvent>().exec();
      if (existing && this.sameExecution(existing, event)) return;
      throw new Error(`Execution event ${event.eventId} already exists with different content`, {
        cause: error,
      });
    }
  }

  private sameExecution(left: JournalEvent, right: JournalEvent): boolean {
    return left.eventId === right.eventId && left.tradeId === right.tradeId
      && left.type === right.type && left.market === right.market
      && left.direction === right.direction && left.timestamp === right.timestamp
      && left.price === right.price && left.quantity === right.quantity
      && left.fee === right.fee && left.reason === right.reason
      && left.realizedPnl === right.realizedPnl && left.balance === right.balance
      && left.stop === right.stop && left.target === right.target
      && (left.funding ?? 0) === (right.funding ?? 0);
  }
}
