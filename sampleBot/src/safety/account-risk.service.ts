import {
  Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { randomUUID } from "node:crypto";
import type { Connection } from "mongoose";
import { EXECUTION_VENUE, type AccountSnapshot, type ExecutionVenue } from "../execution/execution-venue.js";

export interface AccountRiskLimits {
  /** 0 disables the aggregate notional limit. */
  maxNotionalUsd: number;
  /** 1 means the account may use its entire value as margin. */
  maxMarginUtilization: number;
  /** 0 disables the simultaneous-position limit. */
  maxOpenPositions: number;
  /** 0 disables the account-wide daily loss limit. */
  maxDailyLossPct: number;
}

export interface AccountRiskReservation {
  _id: string;
  [key: string]: unknown;
  accountKey: string;
  botName: string;
  market: string;
  tradeId: string;
  notionalUsd: number;
  marginUsd: number;
  createdAt: number;
  expiresAt: number;
}

export interface AccountRiskStatus {
  enabled: boolean;
  state: "disabled" | "not_checked" | "allowed" | "blocked" | "unavailable";
  reason: string | null;
  source: AccountSnapshot["source"] | null;
  asOf: number | null;
  usage: {
    accountValueUsd: number;
    marginUsedUsd: number;
    notionalUsd: number;
    unrealizedPnlUsd: number;
    openPositions: number;
    reservedNotionalUsd: number;
    reservedMarginUsd: number;
  } | null;
  limits: AccountRiskLimits;
  daily: { day: string; startEquityUsd: number; lossPct: number } | null;
}

export interface AccountRiskDecision {
  allowed: boolean;
  reason?: string;
  /** Set when a pre-entry reservation must be released after the attempt. */
  reservationId: string | null;
}

export interface AccountRiskInput {
  botName: string;
  network: "mainnet" | "testnet";
  accountAddress: string | null;
  market: string;
  tradeId: string;
  notionalUsd: number;
  marginUsd: number;
  now?: number;
}

interface ReservationTotals {
  count: number;
  notionalUsd: number;
  marginUsd: number;
}

/** Raw-driver documents use string `_id`s for account keys and reservations. */
type RiskDocument = { _id: string; [key: string]: unknown };

/**
 * Pure portfolio arithmetic. Keeping it separate from MongoDB and the venue
 * makes the limit semantics directly testable and reproducible.
 *
 * Order of checks is significant for operator diagnosis:
 * 1. invalid/unavailable account state,
 * 2. aggregate notional,
 * 3. margin utilization,
 * 4. simultaneous positions,
 * 5. account-wide daily loss.
 */
export function evaluateAccountRisk(input: {
  snapshot: AccountSnapshot;
  reservations: ReservationTotals;
  notionalUsd: number;
  marginUsd: number;
  limits: AccountRiskLimits;
  dailyStartEquityUsd: number | null;
}): { allowed: true } | { allowed: false; reason: string } {
  const { snapshot, reservations, limits, notionalUsd, marginUsd } = input;
  const values = [
    snapshot.accountValueUsd, snapshot.marginUsedUsd, snapshot.notionalUsd,
    snapshot.unrealizedPnlUsd, notionalUsd, marginUsd,
    reservations.notionalUsd, reservations.marginUsd,
  ];
  if (!values.every((value) => Number.isFinite(value))
    || snapshot.accountValueUsd < 0 || snapshot.marginUsedUsd < 0
    || snapshot.notionalUsd < 0 || notionalUsd <= 0 || marginUsd < 0
    || reservations.notionalUsd < 0 || reservations.marginUsd < 0
    || !Number.isSafeInteger(snapshot.openPositions) || snapshot.openPositions < 0) {
    return { allowed: false, reason: "account_state_invalid" };
  }
  if (snapshot.accountValueUsd <= 0) {
    return { allowed: false, reason: "account_equity_unavailable" };
  }
  if (limits.maxNotionalUsd > 0
    && snapshot.notionalUsd + reservations.notionalUsd + notionalUsd > limits.maxNotionalUsd) {
    return { allowed: false, reason: "account_notional_limit" };
  }
  const marginUtilization = (snapshot.marginUsedUsd + reservations.marginUsd + marginUsd)
    / snapshot.accountValueUsd;
  if (limits.maxMarginUtilization < 1 && marginUtilization > limits.maxMarginUtilization) {
    return { allowed: false, reason: "account_margin_utilization_limit" };
  }
  if (limits.maxOpenPositions > 0
    && snapshot.openPositions + reservations.count + 1 > limits.maxOpenPositions) {
    return { allowed: false, reason: "account_position_limit" };
  }
  if (limits.maxDailyLossPct > 0) {
    const start = input.dailyStartEquityUsd;
    if (start === null || !Number.isFinite(start) || start <= 0) {
      return { allowed: false, reason: "account_daily_baseline_unavailable" };
    }
    const lossPct = (start - snapshot.accountValueUsd) / start;
    if (lossPct >= limits.maxDailyLossPct) {
      return { allowed: false, reason: "account_daily_loss_limit" };
    }
  }
  return { allowed: true };
}

const RESERVATIONS = "account_risk_reservations";
const LOCKS = "account_risk_locks";
const DAILY = "account_risk_daily";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function duplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: number }).code === 11_000;
}

/**
 * Account-wide pre-entry guard shared by every bot trading the same Hyperliquid
 * account. Existing exposure is read from the venue, not reconstructed from
 * another bot's journal, so bots on different markets cannot hide each other.
 *
 * A short MongoDB mutex makes "read venue -> check limits -> reserve" atomic
 * across processes. The reservation covers only the in-flight IOC window; once
 * the order reaches the venue, clearinghouse state counts it. Reservations
 * expire so a crash cannot block the account forever.
 */
@Injectable()
export class AccountRiskService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountRiskService.name);
  private last: AccountRiskStatus | null = null;
  private cacheTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(EXECUTION_VENUE) private readonly venue: ExecutionVenue,
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await Promise.all([
        this.collection(RESERVATIONS).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        this.collection(LOCKS).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      ]);
    } catch (error) {
      // The guard still works without TTL cleanup: expired rows are ignored by
      // every query and overwritten by the next lock/reservation.
      this.logger.warn(JSON.stringify({
        event: "account_risk_index_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    this.cacheTimer = setInterval(() => {
      void this.cleanupExpired().catch(() => undefined);
    }, 60_000);
    this.cacheTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.cacheTimer) clearInterval(this.cacheTimer);
  }

  limits(): AccountRiskLimits {
    return {
      maxNotionalUsd: this.config.get<number>("MAX_ACCOUNT_NOTIONAL_USD") ?? 0,
      maxMarginUtilization: this.config.get<number>("MAX_MARGIN_UTILIZATION") ?? 1,
      maxOpenPositions: this.config.get<number>("MAX_ACCOUNT_OPEN_POSITIONS") ?? 0,
      maxDailyLossPct: this.config.get<number>("MAX_ACCOUNT_DAILY_LOSS") ?? 0,
    };
  }

  /** The guard is only authoritative for real exchange exposure. */
  enabled(): boolean {
    if (this.config.get<string>("EXECUTION_MODE") !== "exchange") return false;
    const limits = this.limits();
    return limits.maxNotionalUsd > 0 || limits.maxMarginUtilization < 1
      || limits.maxOpenPositions > 0 || limits.maxDailyLossPct > 0;
  }

  status(): AccountRiskStatus {
    const limits = this.limits();
    if (!this.enabled()) {
      return {
        enabled: false, state: "disabled", reason: "portfolio_guard_disabled",
        source: null, asOf: null, usage: null, limits, daily: null,
      };
    }
    if (!this.last) {
      return {
        enabled: true, state: "not_checked", reason: null,
        source: null, asOf: null, usage: null, limits, daily: null,
      };
    }
    return structuredClone(this.last);
  }

  /**
   * Reads the account, enforces every configured limit and reserves the planned
   * exposure until the caller finishes the IOC attempt. Any inability to verify
   * the account blocks the entry instead of assuming the account is flat.
   */
  async checkAndReserve(input: AccountRiskInput): Promise<AccountRiskDecision> {
    if (!this.enabled()) return { allowed: true, reservationId: null };
    const now = input.now ?? Date.now();
    const accountKey = this.accountKey(input.network, input.accountAddress);
    if (!accountKey) return this.blocked("account_risk_unconfigured", null);
    if (!Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0
      || !Number.isFinite(input.marginUsd) || input.marginUsd < 0) {
      return this.blocked("account_state_invalid", null);
    }

    const lock = await this.acquireLock(accountKey, now);
    if (!lock) return this.blocked("account_risk_check_busy", null);
    try {
      const reservationId = this.reservationId(accountKey, input);
      const existing = await this.collection(RESERVATIONS)
        .findOne({ _id: reservationId, expiresAt: { $gt: now } });
      if (existing) {
        // A retried entry reuses its reservation; checking it again would count
        // the same planned exposure twice.
        return { allowed: true, reservationId };
      }
      const snapshot = await this.venue.accountSnapshot();
      const reservations = await this.reservationTotals(accountKey, now);
      const day = this.utcDay(now);
      const startEquityUsd = await this.dailyBaseline(accountKey, day, snapshot.accountValueUsd, now);
      const decision = evaluateAccountRisk({
        snapshot, reservations, notionalUsd: input.notionalUsd, marginUsd: input.marginUsd,
        limits: this.limits(), dailyStartEquityUsd: startEquityUsd,
      });
      this.recordStatus(decision, snapshot, reservations, startEquityUsd, now);
      if (!decision.allowed) return this.blocked(decision.reason, decision.reason);
      const reservation: AccountRiskReservation = {
        _id: reservationId,
        accountKey,
        botName: input.botName,
        market: input.market,
        tradeId: input.tradeId,
        notionalUsd: input.notionalUsd,
        marginUsd: input.marginUsd,
        createdAt: now,
        expiresAt: now + (this.config.get<number>("ACCOUNT_RISK_RESERVATION_TTL_MS") ?? 120_000),
      };
      // Replace an expired reservation with the same deterministic id.
      await this.collection(RESERVATIONS).replaceOne({ _id: reservationId }, reservation, { upsert: true });
      return { allowed: true, reservationId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(JSON.stringify({
        event: "account_risk_unavailable", accountKey, reason,
      }));
      this.last = {
        enabled: true, state: "unavailable", reason: "account_state_unavailable",
        source: null, asOf: now, usage: null, limits: this.limits(), daily: null,
      };
      return this.blocked("account_state_unavailable", null);
    } finally {
      await this.releaseLock(accountKey, lock);
    }
  }

  /** Releases the in-flight reservation; safe to call more than once. */
  async release(reservationId: string | null): Promise<void> {
    if (!reservationId) return;
    try {
      await this.collection(RESERVATIONS).deleteOne({ _id: reservationId });
    } catch (error) {
      // Expiry is the backstop; a failed release must not fail an entry that
      // the venue already accepted.
      this.logger.warn(JSON.stringify({
        event: "account_risk_release_failed", reservationId,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  private blocked(reason: string, detail: string | null): AccountRiskDecision {
    if (detail) this.logger.warn(JSON.stringify({ event: "account_risk_blocked", reason, detail }));
    return { allowed: false, reason, reservationId: null };
  }

  private recordStatus(
    decision: { allowed: true } | { allowed: false; reason: string },
    snapshot: AccountSnapshot,
    reservations: ReservationTotals,
    startEquityUsd: number,
    now: number,
  ): void {
    const day = this.utcDay(now);
    this.last = {
      enabled: true,
      state: decision.allowed ? "allowed" : "blocked",
      reason: decision.allowed ? null : decision.reason,
      source: snapshot.source,
      asOf: snapshot.asOf,
      usage: {
        accountValueUsd: snapshot.accountValueUsd,
        marginUsedUsd: snapshot.marginUsedUsd,
        notionalUsd: snapshot.notionalUsd,
        unrealizedPnlUsd: snapshot.unrealizedPnlUsd,
        openPositions: snapshot.openPositions,
        reservedNotionalUsd: reservations.notionalUsd,
        reservedMarginUsd: reservations.marginUsd,
      },
      limits: this.limits(),
      daily: {
        day,
        startEquityUsd,
        lossPct: startEquityUsd > 0
          ? (startEquityUsd - snapshot.accountValueUsd) / startEquityUsd : 0,
      },
    };
  }

  private accountKey(
    network: "mainnet" | "testnet", accountAddress: string | null,
  ): string | null {
    if (!accountAddress) return null;
    return `${network}:${accountAddress.toLowerCase()}`;
  }

  private reservationId(accountKey: string, input: AccountRiskInput): string {
    return `${accountKey}:${input.botName}:${input.tradeId}`;
  }

  private utcDay(now: number): string {
    return new Date(now).toISOString().slice(0, 10);
  }

  private collection(name: string) {
    if (!this.connection.db || this.connection.readyState !== 1) {
      throw new Error("Account risk database is unavailable");
    }
    return this.connection.db.collection<RiskDocument>(name);
  }

  private async acquireLock(accountKey: string, now: number): Promise<string | null> {
    const token = randomUUID();
    const expiresAt = now + (this.config.get<number>("ACCOUNT_RISK_LOCK_MS") ?? 5_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const acquired = await this.collection(LOCKS).findOneAndUpdate(
          { _id: accountKey, $or: [{ expiresAt: { $lte: now } }, { token }] },
          { $set: { token, expiresAt } },
          { upsert: true, returnDocument: "after" },
        );
        if (acquired) return token;
      } catch (error) {
        if (!duplicateKey(error)) {
          this.logger.warn(JSON.stringify({
            event: "account_risk_lock_failed", accountKey,
            message: error instanceof Error ? error.message : String(error),
          }));
        }
      }
      await sleep(25 * (attempt + 1));
    }
    return null;
  }

  private async releaseLock(accountKey: string, token: string): Promise<void> {
    try {
      await this.collection(LOCKS).deleteOne({ _id: accountKey, token });
    } catch (error) {
      this.logger.warn(JSON.stringify({
        event: "account_risk_lock_release_failed", accountKey,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  private async reservationTotals(
    accountKey: string, now: number,
  ): Promise<ReservationTotals> {
    const rows = await this.collection(RESERVATIONS)
      .find({ accountKey, expiresAt: { $gt: now } })
      .project<{ notionalUsd: number; marginUsd: number }>({ notionalUsd: 1, marginUsd: 1 })
      .toArray();
    return {
      count: rows.length,
      notionalUsd: rows.reduce((total, row) => total + row.notionalUsd, 0),
      marginUsd: rows.reduce((total, row) => total + row.marginUsd, 0),
    };
  }

  private async dailyBaseline(
    accountKey: string, day: string, equityUsd: number, now: number,
  ): Promise<number> {
    const daily = this.collection(DAILY);
    try {
      await daily.updateOne(
        { _id: accountKey, day: { $ne: day } },
        { $set: { day, startEquityUsd: equityUsd, updatedAt: now } },
        { upsert: true },
      );
    } catch (error) {
      if (!duplicateKey(error)) throw error;
    }
    const document = await daily.findOne({ _id: accountKey });
    if (!document || document.day !== day
      || typeof document.startEquityUsd !== "number"
      || !Number.isFinite(document.startEquityUsd) || document.startEquityUsd <= 0) {
      throw new Error("Account daily baseline is unavailable");
    }
    return document.startEquityUsd;
  }

  private async cleanupExpired(): Promise<void> {
    const now = Date.now();
    await Promise.all([
      this.collection(RESERVATIONS).deleteMany({ expiresAt: { $lte: now } }),
      this.collection(LOCKS).deleteMany({ expiresAt: { $lte: now } }),
    ]);
  }
}
