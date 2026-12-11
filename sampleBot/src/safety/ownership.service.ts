import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { randomUUID } from "node:crypto";
import type { Collection, Connection } from "mongoose";

export const EXECUTION_LEASES_COLLECTION = "execution_leases";

export interface ExecutionLease {
  _id: string;
  owner: string;
  epoch: number;
  expiresAt: Date;
  updatedAt: Date;
}

export class OwnershipLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnershipLostError";
  }
}

/**
 * Single-writer fence per bot/network/market/mode.
 *
 * MongoDB is not consulted by the venue, so the lease is only one layer: the
 * deployment must also run a single active executor. The fencing epoch lets a
 * worker detect that a newer owner exists and fail closed instead of sending a
 * stale order.
 */
@Injectable()
export class OwnershipService implements OnModuleDestroy {
  private readonly logger = new Logger(OwnershipService.name);
  private readonly owner = randomUUID();
  private epoch: number | null = null;
  private lostReason: string | null = null;
  private renewal: ReturnType<typeof setInterval> | null = null;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService,
  ) {}

  private get leases(): Collection<ExecutionLease> {
    if (!this.connection.db || this.connection.readyState !== 1) {
      throw new Error("Execution lease database is unavailable");
    }
    return this.connection.db.collection(EXECUTION_LEASES_COLLECTION) as unknown as Collection<ExecutionLease>;
  }

  private ttlMs(): number {
    return this.config.getOrThrow<number>("OWNERSHIP_LEASE_TTL_MS");
  }

  private leaseId(): string {
    return [
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<string>("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<string>("MARKET"),
      this.config.getOrThrow<string>("EXECUTION_MODE"),
    ].join(":");
  }

  get currentEpoch(): number | null {
    return this.epoch;
  }

  get isLost(): boolean {
    return this.lostReason !== null;
  }

  /**
   * Takes the lease when it is free or expired. A live lease held by another
   * owner is a hard failure: upserting over it would create two writers.
   */
  async acquire(now = Date.now()): Promise<number> {
    const expiresAt = new Date(now + this.ttlMs());
    try {
      const lease = await this.leases.findOneAndUpdate(
        {
          _id: this.leaseId(),
          $or: [{ owner: this.owner }, { expiresAt: { $lte: new Date(now) } }],
        },
        { $inc: { epoch: 1 }, $set: { owner: this.owner, expiresAt, updatedAt: new Date(now) } },
        { upsert: true, returnDocument: "after", writeConcern: { w: "majority" } },
      );
      if (!lease) throw new OwnershipLostError("Execution lease acquisition returned no document");
      this.epoch = lease.epoch;
      this.lostReason = null;
      this.startRenewal();
      return lease.epoch;
    } catch (error) {
      if (error instanceof OwnershipLostError) throw error;
      // Duplicate key means another live owner holds the lease; any other
      // failure means ownership is unverified. Both must fail closed.
      this.logger.error(JSON.stringify({
        event: "lease_acquisition_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
      throw new OwnershipLostError(
        `Another executor owns ${this.leaseId()} or the lease could not be verified`,
      );
    }
  }

  /**
   * Verifies the fence before an exchange-critical action and extends it.
   * Throws when this worker no longer owns the allocation.
   */
  async assertOwned(now = Date.now()): Promise<number> {
    if (this.lostReason) throw new OwnershipLostError(this.lostReason);
    if (this.epoch === null) throw new OwnershipLostError("Execution ownership has not been acquired");
    const result = await this.leases.updateOne(
      { _id: this.leaseId(), owner: this.owner, epoch: this.epoch, expiresAt: { $gt: new Date(now) } },
      { $set: { expiresAt: new Date(now + this.ttlMs()), updatedAt: new Date(now) } },
      { writeConcern: { w: "majority" } },
    );
    if (result.matchedCount !== 1) {
      this.lostReason = "Execution ownership was lost: lease expired or a newer epoch took over";
      throw new OwnershipLostError(this.lostReason);
    }
    return this.epoch;
  }

  /**
   * Best-effort ownership for the reconciliation loop. A process that crashed
   * without releasing its lease may start before the TTL expires, so an
   * acquisition failure must be retried here instead of requiring a restart.
   */
  async ensureOwned(now = Date.now()): Promise<number | null> {
    if (this.epoch === null) {
      try {
        return await this.acquire(now);
      } catch {
        return null;
      }
    }
    if (this.lostReason) await this.tryReacquire(now);
    return this.lostReason === null ? this.epoch : null;
  }

  /** Recovers from a transient renewal failure only if the same fence still exists. */
  async tryReacquire(now = Date.now()): Promise<boolean> {
    if (this.epoch === null) {
      try {
        await this.acquire(now);
        return true;
      } catch {
        return false;
      }
    }
    if (!this.lostReason) return true;
    try {
      const result = await this.leases.updateOne(
        { _id: this.leaseId(), owner: this.owner, epoch: this.epoch },
        { $set: { expiresAt: new Date(now + this.ttlMs()), updatedAt: new Date(now) } },
        { writeConcern: { w: "majority" } },
      );
      if (result.matchedCount === 1) {
        this.lostReason = null;
        return true;
      }
    } catch {
      // Still unverified.
    }
    return false;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.renewal) clearInterval(this.renewal);
    this.renewal = null;
    // Graceful shutdown hands the allocation to the next process immediately.
    // Expiring (rather than deleting) the record keeps the fencing epoch
    // monotonic: the next acquire increments it instead of restarting at 1.
    if (this.epoch === null) return;
    try {
      await this.leases.updateOne(
        { _id: this.leaseId(), owner: this.owner, epoch: this.epoch },
        { $set: { expiresAt: new Date(0), updatedAt: new Date() } },
        { writeConcern: { w: "majority" } },
      );
    } catch {
      // The lease expires on its own; never fail shutdown on cleanup.
    }
  }

  private startRenewal(): void {
    if (this.renewal) return;
    const interval = this.config.getOrThrow<number>("OWNERSHIP_RENEW_MS");
    this.renewal = setInterval(() => {
      void this.assertOwned().catch((error: unknown) => {
        this.logger.error(JSON.stringify({
          event: "ownership_lost",
          message: error instanceof Error ? error.message : String(error),
        }));
      });
    }, interval);
    this.renewal.unref?.();
  }
}
