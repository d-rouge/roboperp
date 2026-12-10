import { Module } from "@nestjs/common";
import { JournalModule } from "../journal/journal.module.js";
import { MarketDataModule } from "../market-data/market-data.module.js";
import { HyperliquidExecutionAdapter } from "../paper-execution/hyperliquid-execution.adapter.js";
import { EXECUTION_VENUE } from "./execution-venue.js";
import { ExecutionVenueRouter } from "./execution-venue.router.js";
import { PaperVenue } from "./paper-venue.js";

@Module({
  imports: [MarketDataModule, JournalModule],
  providers: [
    HyperliquidExecutionAdapter,
    PaperVenue,
    ExecutionVenueRouter,
    { provide: EXECUTION_VENUE, useExisting: ExecutionVenueRouter },
  ],
  exports: [EXECUTION_VENUE],
})
export class ExecutionModule {}
