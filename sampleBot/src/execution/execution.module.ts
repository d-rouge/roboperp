import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { JournalModule } from "../journal/journal.module.js";
import { MarketDataModule } from "../market-data/market-data.module.js";
import { HyperliquidExecutionAdapter } from "../paper-execution/hyperliquid-execution.adapter.js";
import { EXECUTION_VENUE } from "./execution-venue.js";
import { ExecutionVenueRouter } from "./execution-venue.router.js";
import { PaperVenue } from "./paper-venue.js";
import {
  PAPER_EXIT_CURSOR_MODEL, PaperExitCursorSchema, PaperExitCursorService,
} from "./paper-exit-cursor.js";

@Module({
  imports: [
    MarketDataModule,
    JournalModule,
    MongooseModule.forFeature([
      { name: PAPER_EXIT_CURSOR_MODEL, schema: PaperExitCursorSchema },
    ]),
  ],
  providers: [
    HyperliquidExecutionAdapter,
    PaperVenue,
    PaperExitCursorService,
    ExecutionVenueRouter,
    { provide: EXECUTION_VENUE, useExisting: ExecutionVenueRouter },
  ],
  exports: [EXECUTION_VENUE],
})
export class ExecutionModule {}
