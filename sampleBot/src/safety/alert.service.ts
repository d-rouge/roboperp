import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export type AlertSeverity = "critical" | "warning";

interface AlertRecord {
  at: number;
  severity: AlertSeverity;
  code: string;
  message: string;
  context: Record<string, unknown>;
}

/**
 * Operator alerting that does not depend on MongoDB.
 *
 * Operational events live in `bot_events`, and a database outage removes that
 * channel exactly when alerts matter most. This service always writes to the
 * process log and optionally posts to an external webhook with deduplication.
 */
@Injectable()
export class AlertService {
  private readonly logger = new Logger(AlertService.name);
  private readonly dedup = new Map<string, number>();

  constructor(private readonly config: ConfigService) {}

  async raise(
    severity: AlertSeverity,
    code: string,
    message: string,
    context: Record<string, unknown> = {},
  ): Promise<void> {
    const now = Date.now();
    const key = `${severity}:${code}:${message}`;
    const dedupMs = this.config.get<number>("ALERT_DEDUP_MS") ?? 60_000;
    const last = this.dedup.get(key);
    if (last !== undefined && now - last < dedupMs) return;
    this.dedup.set(key, now);
    if (this.dedup.size > 500) {
      for (const [entry, at] of this.dedup) {
        if (now - at >= dedupMs) this.dedup.delete(entry);
      }
    }

    const alert: AlertRecord = { at: now, severity, code, message, context };
    if (severity === "critical") {
      this.logger.error(JSON.stringify({ event: "operator_alert", ...alert }));
    } else {
      this.logger.warn(JSON.stringify({ event: "operator_alert", ...alert }));
    }

    const webhook = this.config.get<string>("ALERT_WEBHOOK_URL");
    if (!webhook) return;
    try {
      const response = await fetch(webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bot: this.config.get<string>("BOT_NAME") ?? "unknown",
          network: this.config.get<string>("HYPERLIQUID_NETWORK") ?? "unknown",
          mode: this.config.get<string>("EXECUTION_MODE") ?? "unknown",
          ...alert,
        }),
        signal: AbortSignal.timeout(this.config.get<number>("ALERT_TIMEOUT_MS") ?? 5_000),
      });
      if (!response.ok) {
        this.logger.warn(`Alert webhook responded ${response.status}`);
      }
    } catch (error) {
      // The external channel is best effort; the process log already has it.
      this.logger.warn(`Alert webhook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
