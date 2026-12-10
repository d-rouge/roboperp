import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { DecisionService } from "./decision.service.js";
import { SIGNAL_DECISION_MODEL, SignalDecisionSchema } from "./decision.schema.js";

@Module({
  imports: [MongooseModule.forFeature([
    { name: SIGNAL_DECISION_MODEL, schema: SignalDecisionSchema },
  ])],
  providers: [DecisionService],
  exports: [DecisionService],
})
export class DecisionsModule {}
