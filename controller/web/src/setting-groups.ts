import type { BotSettings, StrategyDefinition } from './bot.types'
import { currency, decimal } from './market-context'
import type { SettingId } from './settings-fields'

export interface Setting {
  id: SettingId;
  label: string;
  value: string;
  description: string;
}

export interface SettingGroup {
  id: string;
  title: string;
  settings: Setting[];
}

function percentage(value: number): string {
  return `${decimal(value * 100)}%`
}

export function buildSettingGroups(
  settings: BotSettings, availableStrategies: StrategyDefinition[],
): SettingGroup[] {
  const kind = settings.operationContext
  const selectedStrategy = availableStrategies.find((strategy) => strategy.id === settings.strategyId)
  const strategyGroup: SettingGroup = {
    id: 'strategy',
    title: 'Strategy',
    settings: [
      {
        id: 'strategyId',
        label: 'Selected strategy',
        value: selectedStrategy?.label ?? `Unknown strategy (${settings.strategyId})`,
        description: selectedStrategy?.description ?? 'Restart the bot to refresh available strategies.',
      },
    ],
  }
  const allocationGroup: SettingGroup = {
    id: 'allocation',
    title: 'Strategy allocation',
    settings: [
      {
        id: 'paperCapitalUsd',
        label: 'Allocated capital',
        value: currency(settings.paperCapitalUsd),
        description: 'Maximum USDC allocation reserved for this strategy.',
      },
      ...(kind === 'perpetual' ? [{
        id: 'leverage' as const,
        label: 'Isolated leverage',
        value: `${settings.leverage}x`,
        description: 'Perpetual leverage applied to the strategy allocation.',
      }] : []),
    ],
  }
  const executionGroup: SettingGroup = {
    id: 'execution',
    title: 'Broker',
    settings: [
      {
        id: 'executionMode',
        label: 'Execution mode',
        value: settings.execution.mode === 'paper' ? 'Paper (simulated)' : 'Exchange (real orders)',
        description: 'Paper fills orders locally; exchange sends them to the configured network.',
      },
      {
        id: 'slippageBps',
        label: 'Execution slippage',
        value: `${decimal(settings.execution.slippageBps)} bps`,
        description: 'Price protection on entry, and the book depth counted as executable.',
      },
    ],
  }
  if (kind === 'spot') return [strategyGroup, allocationGroup, executionGroup]
  return [
    strategyGroup,
    allocationGroup,
    {
      id: 'risk',
      title: 'Risk',
      settings: [
        {
          id: 'riskPerTrade',
          label: 'Risk per trade',
          value: percentage(settings.risk.riskPerTrade),
          description: 'Share of the balance at risk on each trade.',
        },
        {
          id: 'maxDailyLoss',
          label: 'Maximum daily loss',
          value: percentage(settings.risk.maxDailyLoss),
          description: 'Daily limit based on starting capital.',
        },
        {
          id: 'maxDailyTrades',
          label: 'Maximum trades per day',
          value: `${settings.risk.maxDailyTrades}`,
          description: 'Maximum number of entries in one UTC day.',
        },
        {
          id: 'cooldownCandles',
          label: 'Cooldown after closing',
          value: `${settings.risk.cooldownCandles} 5-minute candles`,
          description: 'Minimum wait before considering another trade.',
        },
      ],
    },
    {
      id: 'exits',
      title: 'Exit rules',
      settings: [
        {
          id: 'stopAtrMultiplier',
          label: 'Stop loss',
          value: `${decimal(settings.execution.stopAtrMultiplier)} × ATR`,
          description: 'Stop distance relative to volatility.',
        },
        {
          id: 'targetRMultiplier',
          label: 'Profit target',
          value: `${decimal(settings.execution.targetRMultiplier)}R`,
          description: 'Target expressed as a multiple of risk.',
        },
      ],
    },
    executionGroup,
  ]
}
