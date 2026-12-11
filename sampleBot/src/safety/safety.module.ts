import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ExecutionModule } from "../execution/execution.module.js";
import { JournalModule } from "../journal/journal.module.js";
import { AlertService } from "./alert.service.js";
import { AccountRiskService } from "./account-risk.service.js";
import { EvaluationCursorService } from "./evaluation-cursor.service.js";
import {
  EXECUTION_INTENT_MODEL, ExecutionIntentSchema,
} from "./execution-intent.schema.js";
import { ExecutionIntentService } from "./execution-intent.service.js";
import { OwnershipService } from "./ownership.service.js";
import { ReconciliationService } from "./reconciliation.service.js";
import { RuntimeStateService } from "./runtime-state.service.js";
import { ScopeGuardService } from "./scope-guard.service.js";

/**
 * Safety boundary: durable intents, the single-writer fence, runtime state and
 * exchange-first reconciliation. It has no dependency on the execution service,
 * so the execution path can depend on it without a module cycle.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: EXECUTION_INTENT_MODEL, schema: ExecutionIntentSchema },
    ]),
    JournalModule,
    ExecutionModule,
  ],
  providers: [
    AlertService,
    AccountRiskService,
    ExecutionIntentService,
    OwnershipService,
    RuntimeStateService,
    ScopeGuardService,
    EvaluationCursorService,
    ReconciliationService,
  ],
  exports: [
    AlertService,
    AccountRiskService,
    ExecutionIntentService,
    OwnershipService,
    RuntimeStateService,
    ScopeGuardService,
    EvaluationCursorService,
    ReconciliationService,
  ],
})
export class SafetyModule {}
