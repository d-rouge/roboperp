import { Injectable } from "@nestjs/common";
import { emaAtrPullbackMetadata, strategyCatalog } from "@algo-trading/strategies";
import { EmaAtrPullbackStrategy } from "./ema-atr-pullback.strategy.js";
import type { Strategy, StrategyMetadata } from "./strategy.types.js";
import type { Issue } from "@algo-trading/strategies/contracts";
import { compatibilityIssues } from "./strategy-capabilities.js";

export const DEFAULT_STRATEGY_ID = emaAtrPullbackMetadata.id;

@Injectable()
export class StrategyRegistry {
  private readonly entries: ReadonlyMap<string, { metadata: StrategyMetadata; implementation: Strategy }>;
  private selected: Strategy | null = null;
  private issues: readonly Issue[] = compatibilityIssues(null);

  constructor(emaAtrPullback: EmaAtrPullbackStrategy) {
    const installed = new Map<string, Strategy>([[DEFAULT_STRATEGY_ID, emaAtrPullback]]);
    this.entries = new Map(strategyCatalog.flatMap((definition) => {
      const implementation = installed.get(definition.id);
      if (!implementation) return [];
      const metadata: StrategyMetadata = {
        id: definition.id,
        label: definition.name,
        description: definition.description,
        operationContexts: [...definition.products],
        parameters: definition.parameters,
        descriptorHash: definition.descriptorHash,
        packageVersion: definition.packageVersion,
        implementationVersion: definition.implementationVersion,
        parameterSchemaVersion: definition.parameterSchemaVersion,
        stateSchemaVersion: definition.stateSchemaVersion,
      };
      return [[definition.id, { metadata, implementation }] as const];
    }));
    if (this.entries.size !== installed.size) {
      throw new Error("Installed strategy is missing from the strategy catalog");
    }
  }

  get availableStrategies(): StrategyMetadata[] {
    return [...this.entries.values()].map(({ metadata }) => structuredClone({
      ...metadata, compatibility: { compatible: this.issues.length === 0, issues: this.issues },
    }));
  }

  metadata(id: string): StrategyMetadata {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown saved strategy ID: ${id}`);
    return structuredClone(entry.metadata);
  }

  setCompatibility(issues: readonly Issue[]): void {
    this.issues = structuredClone(issues);
  }

  get compatibilityBlockReason(): string | null {
    return this.issues[0]?.code ?? null;
  }

  select(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown saved strategy ID: ${id}`);
    this.selected = entry.implementation;
  }

  get active(): Strategy {
    if (!this.selected) throw new Error("Strategy has not been selected at startup");
    return this.selected;
  }
}
