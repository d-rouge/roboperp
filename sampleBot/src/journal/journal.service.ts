import { Injectable } from "@nestjs/common";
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
export class JournalService {
  constructor(
    @InjectModel(PAPER_EVENT_MODEL) private readonly model: Model<JournalEvent>,
  ) {}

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
}
