import type { MarketAccount } from './market-account'
import type { BotConfiguration } from './bot.types'

export interface MarketDetail {
  label: string;
  value: string;
  description?: string;
}

export function botConfigurationSubtitle(
  configuration: BotConfiguration,
  account: MarketAccount | null,
): string {
  if (!configuration.settings) return 'uninitialized'
  const strategy = configuration.availableStrategies.find(
    (entry) => entry.id === configuration.settings?.strategyId,
  )
  if (!strategy) return 'uninitialized'
  const market = account?.market.kind === configuration.operationContext
    ? `${account.market.symbol} ${account.market.kind}`
    : 'Selected market unavailable'
  return `${market} - ${strategy.label}`
}

export function decimal(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export function currency(value: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

export function buildCapitalDetails(
  account: MarketAccount | null, kind: 'spot' | 'perpetual',
): MarketDetail[] {
  const current = account?.market.kind === kind ? account : null
  const balances = current?.balances
  const details: MarketDetail[] = [{
    label: current?.accountAbstraction === 'unifiedAccount'
      ? 'Unified USDC available' : kind === 'spot' ? 'Spot USDC available' : 'Perpetual USD available',
    value: balances ? balances.availableUsd.toLocaleString('en-US', {
      style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 20,
    }) : 'Unavailable',
  }]
  if (kind === 'spot' && current) {
    details.push({
      label: `Spot ${current.market.symbol.split('/')[0]} available`,
      value: balances?.availableBase === null || balances?.availableBase === undefined
        ? 'Unavailable' : balances.availableBase.toLocaleString('en-US', { maximumFractionDigits: 20 }),
    })
  }
  return details
}

export function buildMarketDetails(account: MarketAccount | null): MarketDetail[] {
  if (!account) return []

  const details: MarketDetail[] = []
  if (account.market.kind === 'spot') {
    if (!account.market.isCanonical) {
      details.push({
        label: 'Market status',
        value: 'Noncanonical spot listing',
        description: account.price.source === 'spot mark'
          ? 'A one-sided book uses the exchange mark as a reference, not an executable price.'
          : 'This spot pair is not the canonical BTC/USDC listing; no spot execution is enabled.',
      })
    }
    details.push({
      label: 'Best bid / ask',
      value: `${account.price.bidUsd === null ? 'Unavailable' : currency(account.price.bidUsd)} / ${account.price.askUsd === null ? 'Unavailable' : currency(account.price.askUsd)}`,
    })
  }

  if (account.fees) {
    details.push({
      label: 'Fees',
      value: `Taker ${decimal(account.fees.takerBps)} bps · Maker ${decimal(account.fees.makerBps)} bps`,
    })
  }

  if (account.perpetual) {
    details.push({
      label: 'Funding (hourly)',
      value: `${(account.perpetual.hourlyFundingRate * 100).toFixed(6)}%`,
      description:
        'Current hourly rate; realized execution P&L includes only funding already settled at a close.',
    })
  }

  return details
}
