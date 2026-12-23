/**
 * Topic derivations (Vern 2026-12-20, P0-MEMORY-CONTEXT-PIPELINE-1220 Q4): for each live ledger
 * topic the sidecar LLM writes about three search queries that look at the topic from genuinely
 * different, non-overlapping angles. They are stored on the topic in the session ledger and are
 * static once set. The Jev recall gate uses the derivations of the two newest live topics as recall
 * query candidates (alongside the user's message, or skip).
 *
 * Storage: table `topic_derivations` in the session ledger, keyed by topic slug (topics.slug is
 * UNIQUE), created on first write. A missing table, a cold ledger handle or any read failure reads
 * as "no derivations yet". Writes are one INSERT OR IGNORE per topic, so the ledger is held for one
 * short statement and a topic keeps its first derivations.
 *
 * Config `topicDerivations` (default ON): { enabled, perTopic (default 3), maxTopicsPerRun (2) }.
 */
import type { DatabaseSync } from "node:sqlite";
import { getCachedLedger } from "./session-ledger.js";

export type TopicDerivationsOptions = {
  enabled?: boolean;
  perTopic?: number;
  maxTopicsPerRun?: number;
};

export type ResolvedTopicDerivations = { enabled: boolean; perTopic: number; maxTopicsPerRun: number };

export type TopicWithDerivations = {
  slug: string;
  label: string;
  digest: string;
  derivations: string[];
};

const DDL =
  "CREATE TABLE IF NOT EXISTS topic_derivations (" +
  "topic_slug TEXT PRIMARY KEY, derivations TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL)";

export function resolveTopicDerivations(
  raw: TopicDerivationsOptions | undefined
): ResolvedTopicDerivations {
  const int = (v: unknown, d: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.min(max, Math.floor(v)) : d;
  return {
    enabled: raw?.enabled !== false,
    perTopic: int(raw?.perTopic, 3, 6),
    maxTopicsPerRun: int(raw?.maxTopicsPerRun, 2, 6),
  };
}

function parseList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
  } catch {
    return [];
  }
}

/** The newest `n` live, model-classified topics that already have derivations, newest first. */
export function readTopicDerivationsFromDb(db: DatabaseSync, n = 2): TopicWithDerivations[] {
  if (n <= 0) return [];
  try {
    const rows = db
      .prepare(
        `SELECT t.slug AS slug, t.label AS label, t.digest AS digest, d.derivations AS derivations
         FROM topics t JOIN topic_derivations d ON d.topic_slug = t.slug
         WHERE t.terminal_at IS NULL
           AND EXISTS (SELECT 1 FROM turn_topics tt
                       WHERE tt.topic_id = t.topic_id AND tt.source = 'model')
         ORDER BY t.last_seen_seq DESC LIMIT ?`
      )
      .all(Math.floor(n)) as Array<{ slug: string; label: string; digest: string | null; derivations: string }>;
    return rows
      .map((r) => ({
        slug: String(r.slug),
        label: typeof r.label === "string" && r.label ? r.label : String(r.slug),
        digest: typeof r.digest === "string" ? r.digest : "",
        derivations: parseList(r.derivations),
      }))
      .filter((r) => r.slug && r.derivations.length > 0);
  } catch {
    return [];
  }
}

/** Reader for the recall path: the session's two newest live topics' derivations. Never throws. */
export function readTopicDerivations(sessionKey: string, n = 2): TopicWithDerivations[] {
  const db = getCachedLedger(sessionKey);
  return db ? readTopicDerivationsFromDb(db, n) : [];
}

/** Live, model-classified topics (newest first) that have no derivations yet. */
export function topicsMissingDerivationsFromDb(
  db: DatabaseSync,
  limit: number
): Array<{ slug: string; label: string; digest: string }> {
  if (limit <= 0) return [];
  try {
    db.exec(DDL);
  } catch {
    // read-only or locked ledger: the query below still runs if the table exists
  }
  try {
    const rows = db
      .prepare(
        `SELECT t.slug AS slug, t.label AS label, t.digest AS digest FROM topics t
         WHERE t.terminal_at IS NULL
           AND EXISTS (SELECT 1 FROM turn_topics tt
                       WHERE tt.topic_id = t.topic_id AND tt.source = 'model')
           AND NOT EXISTS (SELECT 1 FROM topic_derivations d WHERE d.topic_slug = t.slug)
         ORDER BY t.last_seen_seq DESC LIMIT ?`
      )
      .all(Math.floor(limit)) as Array<{ slug: string; label: string; digest: string | null }>;
    return rows
      .filter((r) => typeof r.slug === "string" && r.slug)
      .map((r) => ({
        slug: r.slug,
        label: typeof r.label === "string" && r.label ? r.label : r.slug,
        digest: typeof r.digest === "string" ? r.digest : "",
      }));
  } catch {
    return [];
  }
}

/** Store a topic's derivations once (INSERT OR IGNORE: the first set stays). Returns true if written. */
export function writeTopicDerivationsToDb(
  db: DatabaseSync,
  slug: string,
  derivations: string[],
  model: string | null,
  now: number = Date.now()
): boolean {
  if (!slug || derivations.length === 0) return false;
  try {
    db.exec(DDL);
    const res = db
      .prepare(
        "INSERT OR IGNORE INTO topic_derivations (topic_slug, derivations, model, created_at) VALUES (?,?,?,?)"
      )
      .run(slug, JSON.stringify(derivations), model, now);
    return Number(res.changes) > 0;
  } catch {
    return false;
  }
}

export const DERIVATION_SYSTEM = [
  "You write search queries for a memory bank.",
  "You are given one conversation topic. Write exactly N short search queries (N is given) that",
  "each look at the topic from a genuinely different angle, so that each query would retrieve",
  "different memories: for example the decision and its reasons, the mechanism or code involved,",
  "the problems or failures seen, the people or systems affected, the history before it.",
  "The queries must not overlap or paraphrase each other. Each is one line of plain words,",
  "at most 20 words, with no numbering.",
  'Answer with a JSON array of strings only, for example ["query one", "query two", "query three"].',
].join("\n");

export function derivationPrompt(topic: { label: string; digest: string }, n: number): string {
  return [`N = ${n}`, `Topic: ${topic.label}`, `Summary: ${topic.digest || "(none)"}`].join("\n");
}

/** Parse the model answer: the first JSON array of strings in the text, trimmed, deduped, capped. */
export function parseDerivations(text: string, n: number): string[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of arr) {
    if (typeof v !== "string") continue;
    const q = v.replace(/\s+/g, " ").trim().slice(0, 200);
    const k = q.toLowerCase();
    if (!q || seen.has(k)) continue;
    seen.add(k);
    out.push(q);
    if (out.length >= n) break;
  }
  return out;
}

export type DerivationLlm = (system: string, user: string) => Promise<{ text: string; model?: string | null }>;

/**
 * For up to `maxTopicsPerRun` live topics without derivations: ask the LLM, store the result.
 * In-flight slugs are skipped so two runs never ask for the same topic at once. Never throws.
 */
export async function runTopicDerivations(params: {
  db: DatabaseSync;
  sessionKey: string;
  cfg: ResolvedTopicDerivations;
  llm: DerivationLlm;
  inFlight?: Set<string>;
  log?: (msg: string) => void;
}): Promise<{ written: string[]; failed: string[] }> {
  const { db, cfg, llm } = params;
  const inFlight = params.inFlight ?? new Set<string>();
  const written: string[] = [];
  const failed: string[] = [];
  if (!cfg.enabled) return { written, failed };
  const todo = topicsMissingDerivationsFromDb(db, cfg.maxTopicsPerRun).filter(
    (t) => !inFlight.has(params.sessionKey + "\u0000" + t.slug)
  );
  for (const topic of todo) {
    const key = params.sessionKey + "\u0000" + topic.slug;
    inFlight.add(key);
    try {
      const res = await llm(DERIVATION_SYSTEM, derivationPrompt(topic, cfg.perTopic));
      const list = parseDerivations(res.text ?? "", cfg.perTopic);
      if (list.length > 0 && writeTopicDerivationsToDb(db, topic.slug, list, res.model ?? null)) {
        written.push(topic.slug);
      } else {
        failed.push(topic.slug);
      }
    } catch (e) {
      failed.push(topic.slug);
      params.log?.(`[topic-derivations] ${topic.slug}: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    } finally {
      inFlight.delete(key);
    }
  }
  return { written, failed };
}
