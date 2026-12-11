import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import type { Connection } from "mongoose";
import { UNRESOLVED_INTENT_STATES } from "./types.js";

type ExecutionMode = "paper" | "exchange";

interface OpenScopeRow {
  _id: { market: string; mode: ExecutionMode };
  type: "OPEN" | "CLOSE" | "REDUCE";
}

/**
 * Cross-scope guard for allocation and mode changes.
 *
 * Reconciliation covers the active scope. This service prevents an entry from
 * being authorized while another market or execution mode still has an open
 * journal position or an unresolved intent: switching scope must not hide old
 * exposure.
 */
@Injectable()
export class ScopeGuardService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService,
  ) {}

  private get database() {
    if (!this.connection.db || this.connection.readyState !== 1) {
      throw new Error("Scope guard database is unavailable");
    }
    return this.connection.db;
  }

  async blockReason(): Promise<string | null> {
    const botName = this.config.getOrThrow<string>("BOT_NAME");
    const network = this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK");
    const market = this.config.getOrThrow<string>("MARKET");
    const mode = this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE");

    // The active scope is covered by runtime reconciliation. This guard only
    // looks for unresolved work that a scope change could hide.
    const unresolved = await this.database.collection("execution_intents").countDocuments({
      botName,
      network,
      state: { $in: [...UNRESOLVED_INTENT_STATES] },
      $nor: [{ market, mode }],
    });
    if (unresolved > 0) return "unresolved_execution_intent_in_other_scope";

    const open = await this.database.collection("execution_events").aggregate<OpenScopeRow>([
      { $match: { botName, network } },
      { $addFields: { modeKey: { $ifNull: ["$mode", "exchange"] } } },
      { $sort: { timestamp: 1, _id: 1 } },
      {
        $group: {
          _id: { market: "$market", mode: "$modeKey" },
          type: { $last: "$type" },
        },
      },
      { $match: { type: { $in: ["OPEN", "REDUCE"] } } },
    ]).toArray();
    const foreign = open.some((row) =>
      row._id.market !== market || row._id.mode !== mode);
    return foreign ? "open_position_in_other_scope" : null;
  }
}
