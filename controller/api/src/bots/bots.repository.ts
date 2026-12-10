import { MongoClient } from 'mongodb';
import type { BotDocument } from './bot-types.js';

export interface ExecutionEventDocument {
  realizedPnl: number | null;
  type: 'OPEN' | 'CLOSE';
}

export interface PerformanceEventDocument {
  type: 'OPEN' | 'CLOSE';
  timestamp: number;
  realizedPnl: number | null;
  funding: number | null;
  fundingCharges?: { timestamp: number; amount: number }[];
}

/**
 * Owns the raw MongoDB connection used by the controller. Keeping the client
 * here leaves `BotsService` focused on validation and orchestration, and lets
 * tests keep stubbing `MongoClient.prototype.db`.
 */
export class BotsRepository {
  private readonly client = new MongoClient(
    process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/samplebot',
    { serverSelectionTimeoutMS: 5000 },
  );

  database() {
    return this.client.db();
  }

  bots() {
    return this.database().collection<BotDocument>('bots');
  }

  executionEvents() {
    return this.database().collection<ExecutionEventDocument>('execution_events');
  }

  async performanceEvents(
    botName: string,
    network: 'mainnet' | 'testnet',
    mode: 'paper' | 'exchange',
  ): Promise<PerformanceEventDocument[]> {
    return this.database()
      .collection<PerformanceEventDocument>('execution_events')
      .find(
        {
          botName,
          network,
          ...(mode === 'exchange'
            ? { $or: [{ mode: 'exchange' }, { mode: { $exists: false } }] }
            : { mode }),
        },
        { projection: { _id: 0, type: 1, timestamp: 1, realizedPnl: 1, funding: 1, fundingCharges: 1 } },
      )
      .sort({ timestamp: 1 })
      .toArray();
  }

  private modeFilter(mode: 'paper' | 'exchange') {
    return mode === 'exchange'
      ? { $or: [{ mode: 'exchange' }, { mode: { $exists: false } }] }
      : { mode };
  }

  async recentTrades(
    botName: string, network: 'mainnet' | 'testnet', mode: 'paper' | 'exchange', limit: number,
  ) {
    return this.database()
      .collection('execution_events')
      .find(
        { botName, network, type: 'CLOSE', ...this.modeFilter(mode) },
        { projection: {
          _id: 0, tradeId: 1, type: 1, timestamp: 1, market: 1, direction: 1, price: 1,
          quantity: 1, fee: 1, funding: 1, realizedPnl: 1, reason: 1,
        } },
      )
      .sort({ timestamp: -1 })
      .limit(limit)
      .toArray();
  }

  async tradeEvents(
    botName: string, network: 'mainnet' | 'testnet', mode: 'paper' | 'exchange', tradeId: string,
  ) {
    return this.database()
      .collection('execution_events')
      .find(
        { botName, network, tradeId, ...this.modeFilter(mode) },
        { projection: { _id: 0 } },
      )
      .sort({ timestamp: 1 })
      .toArray();
  }

  async botLogs(
    botName: string, network: 'mainnet' | 'testnet', mode: 'paper' | 'exchange',
    from: number, to: number, limit: number,
  ) {
    return this.database()
      .collection('bot_events')
      .find(
        { botName, network, mode, timestamp: { $gte: new Date(from), $lte: new Date(to) } },
        { projection: { _id: 0 } },
      )
      .sort({ timestamp: -1 })
      .limit(limit)
      .toArray();
  }

  async hasOpenExecution(
    botName: string,
    network: 'mainnet' | 'testnet',
    mode: 'paper' | 'exchange',
  ): Promise<boolean> {
    const latest = await this.database()
      .collection<{ type: 'OPEN' | 'CLOSE' }>('execution_events')
      .findOne(
        {
          botName,
          network,
          ...(mode === 'exchange'
            ? { $or: [{ mode: 'exchange' }, { mode: { $exists: false } }] }
            : { mode }),
        },
        { sort: { timestamp: -1, _id: -1 }, projection: { _id: 0, type: 1 } },
      );
    return latest?.type === 'OPEN';
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
