import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { JournalService } from "./journal.service.js";
import { PAPER_EVENT_MODEL, PaperEventSchema } from "./journal.schema.js";

@Module({
  imports: [
    MongooseModule.forFeature([{ name: PAPER_EVENT_MODEL, schema: PaperEventSchema }]),
  ],
  providers: [JournalService],
  exports: [JournalService],
})
export class JournalModule {}
