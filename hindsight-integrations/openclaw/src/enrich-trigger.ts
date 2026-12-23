/**
 * When the post-turn enrich run fires (feature register L6, restored from the pre-rebuild plugin
 * d39dcfad0 index.ts:5911-6040, Vern's rules of 2026-09):
 * - desk chats only: agent:main:main, and main-agent telegram / dashboard sessions (the old gate
 *   matched on the CHANNEL segment so subagent, cron and heartbeat sessions never enrich);
 * - per-session debounce (default 90 s), stamped only when a run actually starts;
 * - a cap on runs in flight across sessions (default 6; the old spawn cap);
 * - topic novelty from the session ledger: skip when the newest classified turn brings no topic
 *   unseen in the previous `deltaTurns` turns (default 8) AND its top topic is unchanged. No ledger
 *   or no classified turn yet -> fire (young sessions still get their first enrich).
 * The pressure pause (pressure-pause.ts) is checked by the caller before these rules.
 *
 * State is per process; it resets on restart, as the old module-scope maps did.
 */

export type EnrichTriggerOptions = {
  debounceMs?: number;
  maxConcurrent?: number;
  deltaTurns?: number;
  deskOnly?: boolean;
};

export type ResolvedEnrichTrigger = {
  debounceMs: number;
  maxConcurrent: number;
  deltaTurns: number;
  deskOnly: boolean;
};

export type TopicDelta = { newest: string[]; prevTop: string | null; recent: string[] } | null;

export type TriggerDecision =
  | { run: true; reason: "delta" | "no-ledger"; novel: string[]; top: string | null }
  | {
      run: false;
      reason: "not-desk" | "debounce" | "cap" | "no-topic-delta";
      top?: string | null;
    };

export function resolveEnrichTrigger(raw: EnrichTriggerOptions | undefined): ResolvedEnrichTrigger {
  const pos = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
  return {
    debounceMs: pos(raw?.debounceMs, 90_000),
    maxConcurrent: Math.max(1, Math.floor(pos(raw?.maxConcurrent, 6))),
    deltaTurns: Math.max(1, Math.floor(pos(raw?.deltaTurns, 8))),
    deskOnly: raw?.deskOnly !== false,
  };
}

/** The old isDeskSession: the main chat, and main-agent telegram or dashboard sessions. */
export function isDeskSession(sessionKey: string): boolean {
  if (!sessionKey) return false;
  if (sessionKey === "agent:main:main") return true;
  const seg = sessionKey.split(":");
  return seg[0] === "agent" && seg[1] === "main" && (seg[2] === "telegram" || seg[2] === "dashboard");
}

export class EnrichTrigger {
  private lastRunAt = new Map<string, number>();
  private inFlight = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Decide, and on "run" stamp the debounce and take a concurrency slot (release with done()). */
  decide(sessionKey: string, cfg: ResolvedEnrichTrigger, delta: TopicDelta): TriggerDecision {
    if (cfg.deskOnly && !isDeskSession(sessionKey)) return { run: false, reason: "not-desk" };
    const t = this.now();
    const last = this.lastRunAt.get(sessionKey) ?? 0;
    if (last && t - last < cfg.debounceMs) return { run: false, reason: "debounce" };
    if (this.inFlight >= cfg.maxConcurrent) return { run: false, reason: "cap" };
    let decision: TriggerDecision;
    if (delta && delta.newest.length > 0) {
      const novel = delta.newest.filter((s) => !delta.recent.includes(s));
      const topChanged = delta.prevTop != null && delta.newest[0] !== delta.prevTop;
      if (novel.length === 0 && !topChanged) {
        return { run: false, reason: "no-topic-delta", top: delta.newest[0] ?? null };
      }
      decision = { run: true, reason: "delta", novel, top: delta.newest[0] ?? null };
    } else {
      decision = { run: true, reason: "no-ledger", novel: [], top: null };
    }
    // A skipped check never consumes the debounce window; only a real run stamps it.
    this.lastRunAt.set(sessionKey, t);
    if (this.lastRunAt.size > 500) {
      const oldest = this.lastRunAt.keys().next().value;
      if (oldest !== undefined) this.lastRunAt.delete(oldest);
    }
    this.inFlight += 1;
    return decision;
  }

  done(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  get running(): number {
    return this.inFlight;
  }
}
