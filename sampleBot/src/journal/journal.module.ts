import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { JournalService } from "./journal.service.js";
import { ExecutionLedgerService } from "./execution-ledger.service.js";
import { PAPER_EVENT_MODEL, PaperEventSchema } from "./journal.schema.js";
import { CapitalModule } from "../capital/capital.module.js";

@Module({
  imports: [
    MongooseModule.forFeature([{ name: PAPER_EVENT_MODEL, schema: PaperEventSchema }]),
    CapitalModule,
  ],
  providers: [JournalService, ExecutionLedgerService],
  exports: [JournalService, ExecutionLedgerService],
})
export class JournalModule {}
