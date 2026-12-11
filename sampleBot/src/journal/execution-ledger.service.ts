import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { PaperState } from "../risk/risk.types.js";
import { JournalService } from "./journal.service.js";
import type { ExecutionMode } from "../execution/execution-venue.js";
import { replayJournal } from "./replay.js";
import { CapitalAllocationService } from "../capital/capital-allocation.service.js";

/**
 * Injectable view over the shared journal replay. Kept separate from
 * `PaperExecutionService` so reconciliation never depends on the execution
 * service (and never on candles).
 */
@Injectable()
export class ExecutionLedgerService {
  constructor(
    private readonly journal: JournalService,
    private readonly config: ConfigService,
    @Optional() private readonly allocations?: CapitalAllocationService,
  ) {}

  async replay(): Promise<PaperState> {
    if (!this.allocations) return replayJournal(this.journal, this.config);
    const records = await this.allocations.list();
    return replayJournal(this.journal, this.config, this.allocations.epochs(records));
  }

  /**
   * Whether a verified CLOSE event exists for the trade. Reconciliation uses
   * this to distinguish "accounting is recorded, only the intent transition was
   * lost" from a venue-flat position that still has no accounting event.
   */
  async hasCloseEvent(tradeId: string): Promise<boolean> {
    const events = await this.journal.list(
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE"),
    );
    return events.some((event) => event.tradeId === tradeId && event.type === "CLOSE");
  }
}
