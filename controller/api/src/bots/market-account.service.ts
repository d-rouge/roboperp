import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { HttpTransport, InfoClient } from '@nktkas/hyperliquid';
import { Decimal } from 'decimal.js';

export type OperationContext = 'spot' | 'perpetual';

export interface AvailableMarket {
  market: string;
  symbol: string;
  kind: OperationContext;
  isCanonical: boolean;
}

export interface MarketCatalog {
  network: 'mainnet' | 'testnet';
  kind: OperationContext;
  markets: AvailableMarket[];
}

export interface AgentValidity {
  listed: boolean;
  name: string | null;
  validUntil: string | null;
  asOf: string;
}

export interface MarketAccount {
  accountAbstraction: Awaited<ReturnType<InfoClient['userAbstraction']>> | null;
  market: {
    symbol: string;
    kind: OperationContext;
    isCanonical: boolean;
  };
  price: {
    usd: number | null;
    source: 'spot mid' | 'spot mark' | 'perpetual mark';
    bidUsd: number | null;
    askUsd: number | null;
  };
  balances: {
    availableUsd: number;
    availableBase: number | null;
  } | null;
  fees: {
    takerBps: number;
    makerBps: number;
  } | null;
  perpetual: {
    hourlyFundingRate: number;
    maxLeverage: number;
    accountLeverage: { value: number; type: 'cross' | 'isolated' } | null;
    position: {
      direction: 'LONG' | 'SHORT';
      quantity: number;
      entryPrice: number;
      unrealizedPnl: number;
    } | null;
    realizedPnl: number;
  } | null;
  asOf: string;
}

function numeric(value: string, label: string, allowNegative = false): Decimal {
  if (!(allowNegative ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/).test(value)) {
    throw new Error(`Invalid ${label} in Hyperliquid response`);
  }
  const parsed = new Decimal(value);
  if (!parsed.isFinite() || parsed.abs().greaterThan(Number.MAX_SAFE_INTEGER / 100)) {
    throw new Error(`Invalid ${label} in Hyperliquid response`);
  }
  return parsed;
}

function feeBps(value: string, label: string, allowRebate = false): number {
  const bps = numeric(value, label, allowRebate).mul(10_000);
  if (bps.abs().greaterThan(100)) throw new Error(`Invalid ${label} in Hyperliquid response`);
  return bps.toDecimalPlaces(4).toNumber();
}

function available(total: string, hold: string, label: string): number {
  const balance = numeric(total, label).minus(numeric(hold, `${label} hold`));
  if (balance.isNegative()) throw new Error(`${label} hold exceeds balance`);
  return balance.toNumber();
}

type SpotState = Awaited<ReturnType<InfoClient['spotClearinghouseState']>>;

function spotAvailable(state: SpotState, token: number, unified: boolean, requireMaintenance = false): number {
  const balance = state.balances.find((entry) => 'token' in entry && entry.token === token);
  if (!balance) return 0;
  const free = available(balance.total, balance.hold, `spot token ${token}`);
  if (!unified) return free;
  const limits = state.tokenToAvailableAfterMaintenance?.filter(([index]) => index === token) ?? [];
  if (limits.length > 1) throw new Error(`Duplicate maintenance availability for token ${token}`);
  if (limits.length === 0) {
    if (requireMaintenance && free > 0) throw new Error(`Missing unified maintenance availability for token ${token}`);
    return free;
  }
  // Holds and maintenance are separate limits, not two amounts to subtract.
  return Decimal.min(free, numeric(limits[0][1], `token ${token} maintenance availability`)).toNumber();
}

export interface ExchangeExposure {
  network: 'mainnet' | 'testnet';
  market: string;
  positionQuantity: number;
  openOrderCount: number;
  protectiveOrderCount: number;
  asOf: string;
}

@Injectable()
export class MarketAccountService {
  private readonly logger = new Logger(MarketAccountService.name);

  async listMarkets(network: 'mainnet' | 'testnet', kind: OperationContext): Promise<MarketCatalog> {
    const info = new InfoClient({
      transport: new HttpTransport({ isTestnet: network === 'testnet', timeout: 10_000 }),
    });
    try {
      const validName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
      let markets: AvailableMarket[];
      if (kind === 'perpetual') {
        const meta = await info.meta();
        markets = meta.universe.filter((asset) =>
          !asset.isDelisted && validName(asset.name) &&
          Number.isInteger(asset.szDecimals) && asset.szDecimals >= 0 && asset.szDecimals <= 8,
        ).map((asset) => ({
          market: asset.name, symbol: `${asset.name}/USDC`, kind, isCanonical: true,
        }));
      } else {
        const meta = await info.spotMeta();
        const usdc = meta.tokens.find((token) => token.name === 'USDC' && token.isCanonical);
        if (!usdc) throw new Error('Canonical USDC token is unavailable');
        markets = meta.universe.flatMap((pair) => {
          const base = meta.tokens.find((token) => token.index === pair.tokens[0]);
          if (!base || pair.tokens[1] !== usdc.index || !validName(base.name) ||
            meta.tokens.filter((token) => token.name === base.name).length !== 1 ||
            meta.universe.filter((entry) =>
              entry.tokens[0] === base.index && entry.tokens[1] === usdc.index).length !== 1 ||
            (network === 'mainnet' && base.name === 'BTC')) return [];
          return [{
            market: network === 'mainnet' && base.name === 'UBTC' ? 'BTC' : base.name,
            symbol: `${base.name}/USDC`, kind, isCanonical: pair.isCanonical && base.isCanonical,
          }];
        });
      }
      return { network, kind, markets: markets.sort((left, right) => left.symbol.localeCompare(right.symbol)) };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Hyperliquid ${network} ${kind} market catalog failed: ${failure.message}`);
      throw new ServiceUnavailableException('Hyperliquid market list is unavailable', { cause: failure });
    }
  }

  async readAgentValidity(
    network: 'mainnet' | 'testnet',
    accountAddress: string,
    agentAddress: string,
  ): Promise<AgentValidity> {
    const info = new InfoClient({
      transport: new HttpTransport({ isTestnet: network === 'testnet', timeout: 10_000 }),
    });
    try {
      const agents = await info.extraAgents({ user: accountAddress as `0x${string}` });
      const agent = agents.find((entry) => entry.address.toLowerCase() === agentAddress.toLowerCase());
      if (agent?.validUntil !== null && agent?.validUntil !== undefined &&
        (!Number.isSafeInteger(agent.validUntil) || agent.validUntil <= 0 ||
          !Number.isFinite(new Date(agent.validUntil).getTime()))) {
        throw new Error('Invalid API-agent expiry in Hyperliquid response');
      }
      return {
        listed: agent !== undefined,
        name: agent?.name.trim() || null,
        validUntil: agent?.validUntil == null ? null : new Date(agent.validUntil).toISOString(),
        asOf: new Date().toISOString(),
      };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Hyperliquid ${network} API-agent lookup failed: ${failure.message}`);
      throw new ServiceUnavailableException('Hyperliquid API-agent data is unavailable', {
        cause: failure,
      });
    }
  }

  /**
   * Venue-side flat check used by allocation and mode switching. It verifies
   * both the position and resting orders: a zero position with orphan triggers
   * is not a clean allocation to leave behind.
   */
  async readExchangeExposure(
    network: 'mainnet' | 'testnet',
    coin: string,
    accountAddress: string,
  ): Promise<ExchangeExposure> {
    const info = new InfoClient({
      transport: new HttpTransport({ isTestnet: network === 'testnet', timeout: 10_000 }),
    });
    try {
      const user = accountAddress as `0x${string}`;
      const [state, orders] = await Promise.all([
        info.clearinghouseState({ user }),
        info.frontendOpenOrders({ user }),
      ]);
      const position = state.assetPositions.find((asset) => asset.position.coin === coin)?.position;
      const quantity = position ? numeric(position.szi, 'exchange position size', true).toNumber() : 0;
      const marketOrders = orders.filter((order) => order.coin === coin);
      return {
        network,
        market: coin,
        positionQuantity: quantity,
        openOrderCount: marketOrders.length,
        protectiveOrderCount: marketOrders.filter((order) =>
          order.isTrigger && order.reduceOnly).length,
        asOf: new Date().toISOString(),
      };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Hyperliquid ${network} exposure check for ${coin} failed: ${failure.message}`);
      throw new ServiceUnavailableException('Exchange exposure could not be verified', { cause: failure });
    }
  }

  async read(
    network: 'mainnet' | 'testnet',
    coin: string,
    accountAddress: string | null,
    kind: OperationContext = 'perpetual',
  ): Promise<MarketAccount> {
    const info = new InfoClient({
      transport: new HttpTransport({ isTestnet: network === 'testnet', timeout: 10_000 }),
    });
    try {
      if (kind !== 'spot' && kind !== 'perpetual') throw new Error('Invalid operation context');
      const user = accountAddress as `0x${string}` | null;
      const accountAbstraction = user ? await info.userAbstraction({ user }) : null;
      if (user && accountAbstraction !== 'unifiedAccount' &&
        accountAbstraction !== 'disabled' && accountAbstraction !== 'default') {
        throw new Error(`Unsupported account abstraction: ${String(accountAbstraction)}`);
      }
      const unified = accountAbstraction === 'unifiedAccount';
      const [metadata, account, fees, unifiedSpotMeta, unifiedPerpetualAccount] = await Promise.all([
        kind === 'spot' ? info.spotMetaAndAssetCtxs() : info.metaAndAssetCtxs(),
        user ? kind === 'spot' || unified
          ? info.spotClearinghouseState({ user })
          : info.clearinghouseState({ user }) : Promise.resolve(null),
        user ? info.userFees({ user }) : Promise.resolve(null),
        unified && kind === 'perpetual' ? info.spotMeta() : Promise.resolve(null),
        unified && kind === 'perpetual' && user
          ? info.clearinghouseState({ user }) : Promise.resolve(null),
      ]);
      if (kind === 'spot') {
        const [spot, contexts] = metadata as Awaited<ReturnType<InfoClient['spotMetaAndAssetCtxs']>>;
        const spotBase = network === 'mainnet' && coin === 'BTC' ? 'UBTC' : coin;
        const bases = spot.tokens.filter((token) => token.name === spotBase);
        const base = bases.length === 1 ? bases[0] : undefined;
        const quote = spot.tokens.find((token) => token.name === 'USDC' && token.isCanonical);
        const pairs = spot.universe.filter((market) =>
          market.tokens[0] === base?.index && market.tokens[1] === quote?.index);
        const pair = pairs.length === 1 ? pairs[0] : undefined;
        if (!base || !quote || !pair) throw new Error(`Spot market ${spotBase}/USDC is unavailable on ${network}`);
        const book = await info.l2Book({ coin: pair.name });
        if (!book || book.coin !== pair.name || !Number.isSafeInteger(book.time) || book.time <= 0 ||
          book.time > Date.now() || Date.now() - book.time > 60_000) {
          throw new Error(`Invalid spot order book for ${pair.name}`);
        }
        const bid = book.levels[0]?.[0]
          ? numeric(book.levels[0][0].px, 'spot bid').toNumber() : null;
        const ask = book.levels[1]?.[0]
          ? numeric(book.levels[1][0].px, 'spot ask').toNumber() : null;
        if ((bid !== null && bid <= 0) || (ask !== null && ask <= 0) ||
          (bid !== null && ask !== null && bid >= ask)) {
          throw new Error(`Invalid spot bid/ask for ${pair.name}`);
        }
        const spotMark = contexts.find((context) => context.coin === pair.name)?.markPx;
        const mark = spotMark ? numeric(spotMark, 'spot mark price').toNumber() : null;
        if (mark !== null && mark <= 0) throw new Error(`Invalid spot mark price for ${pair.name}`);
        const balances = account as Awaited<ReturnType<InfoClient['spotClearinghouseState']>> | null;
        return {
          accountAbstraction,
          market: { symbol: `${base.name}/USDC`, kind, isCanonical: pair.isCanonical && base.isCanonical },
          price: {
            usd: bid !== null && ask !== null
              ? new Decimal(bid).plus(ask).div(2).toNumber() : mark,
            source: bid !== null && ask !== null ? 'spot mid' : 'spot mark',
            bidUsd: bid, askUsd: ask,
          },
          balances: balances ? {
            availableUsd: spotAvailable(balances, quote.index, unified, unified),
            availableBase: spotAvailable(balances, base.index, unified),
          } : null,
          fees: fees ? {
            takerBps: feeBps(fees.userSpotCrossRate, 'spot taker fee'),
            makerBps: feeBps(fees.userSpotAddRate, 'spot maker fee', true),
          } : null,
          perpetual: null,
          asOf: new Date().toISOString(),
        };
      }
      const [meta, contexts] = metadata as Awaited<ReturnType<InfoClient['metaAndAssetCtxs']>>;
      const index = meta.universe.findIndex((asset) => asset.name === coin && !asset.isDelisted);
      const context = contexts[index];
      if (index < 0 || !context) throw new Error(`Perpetual market ${coin} is unavailable on ${network}`);
      const maxLeverage = meta.universe[index].maxLeverage;
      if (!Number.isFinite(maxLeverage) || maxLeverage <= 0) {
        throw new Error('Invalid perpetual maximum leverage');
      }
      const clearing = unified
        ? unifiedPerpetualAccount
        : account as Awaited<ReturnType<InfoClient['clearinghouseState']>> | null;
      let unifiedBalances: MarketAccount['balances'] = null;
      if (unified) {
        const quote = unifiedSpotMeta?.tokens.find((token) => token.name === 'USDC' && token.isCanonical);
        if (!quote || !account) throw new Error('Unified USDC account data is unavailable');
        unifiedBalances = {
          availableUsd: spotAvailable(account as SpotState, quote.index, true, true),
          availableBase: null,
        };
      }
      const position = clearing?.assetPositions.find((asset) => asset.position.coin === coin)?.position;
      if (position && (!Number.isFinite(position.leverage.value) || position.leverage.value <= 0 ||
        (position.leverage.type !== 'cross' && position.leverage.type !== 'isolated'))) {
        throw new Error('Invalid perpetual account leverage');
      }
      const mark = numeric(context.markPx, 'perpetual mark price').toNumber();
      if (mark <= 0) throw new Error('Invalid perpetual mark price');
      return {
        accountAbstraction,
        market: { symbol: `${coin}/USDC`, kind, isCanonical: true },
        price: { usd: mark, source: 'perpetual mark', bidUsd: null, askUsd: null },
        balances: unified ? unifiedBalances : clearing ? {
          availableUsd: numeric(clearing.withdrawable, 'perpetual available USD').toNumber(),
          availableBase: null,
        } : null,
        fees: fees ? {
          takerBps: feeBps(fees.userCrossRate, 'perpetual taker fee'),
          makerBps: feeBps(fees.userAddRate, 'perpetual maker fee', true),
        } : null,
        perpetual: {
          hourlyFundingRate: numeric(context.funding, 'perpetual funding', true).toNumber(),
          maxLeverage,
          realizedPnl: 0,
          accountLeverage: position ? {
            value: position.leverage.value,
            type: position.leverage.type,
          } : null,
          position: position && Number(position.szi) !== 0 ? {
            direction: Number(position.szi) > 0 ? 'LONG' : 'SHORT',
            quantity: Math.abs(numeric(position.szi, 'perpetual position size', true).toNumber()),
            entryPrice: numeric(position.entryPx, 'perpetual entry price').toNumber(),
            unrealizedPnl: numeric(position.unrealizedPnl, 'perpetual unrealized P&L', true).toNumber(),
          } : null,
        },
        asOf: new Date().toISOString(),
      };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Hyperliquid ${network} ${kind} market/account lookup failed: ${failure.message}`);
      throw new ServiceUnavailableException('Hyperliquid market or account data is unavailable', {
        cause: failure,
      });
    }
  }
}
