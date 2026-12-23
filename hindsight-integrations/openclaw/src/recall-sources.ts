/**
 * Extra candidate sources for the Jev recall (feature register L5 and L10, 12-20 design).
 *
 * Neither injects anything by itself. Each returns candidates `{ id, text, source }` that the
 * recall gate merges into its pool before Jev judges every candidate; Jev's usefulness answer
 * decides whether any of them reaches the prompt.
 *
 * - Wisdom (L5, old index.ts:5848-5900): derived principles from a principles bank, recalled
 *   with the turn's query and filtered to `type:derived_principles` (old code also accepted
 *   context "derived_learnings"). Cached per query prefix; one deadline. The old 500 ms cap
 *   cut every call once the tag-filtered recall took 0.68-0.73 s (12-21), so the default
 *   deadline is 1.5 s.
 * - Thin-subject probe (L10, ruling 2026-09-17, old index.ts:4679-4790): live topics of this
 *   session with few classified turns may have subjects whose history sits in the shared bank
 *   from other desks. At most 2 topics x 2 subjects, newest first; each probe tries the
 *   subject/object pair, then the subject alone, then the object alone when it has 4+ words,
 *   and keeps its first hit; one deadline for the whole lane; at most 2 hits.
 *
 * Both default on. Failures and timeouts return no candidates; they never throw.
 */

export type RecallSourceCandidate = {
  /** Memory id when the server gave one, else a stable synthetic id. */
  id: string;
  text: string;
  source: "wisdom" | "thin-subject";
  /** What produced it: the probe query, or the wisdom bank. */
  detail?: string;
  /** The server's result row, for formatting with the rest of the pool. */
  result: Record<string, unknown>;
};

export type WisdomSourceOptions = {
  enabled?: boolean;
  /** Bank holding derived principles. Default: the bank the turn recalls from. */
  bank?: string;
  /** Tag that marks a derived principle. Default "type:derived_principles". */
  tag?: string;
  /** Deadline for the wisdom recall. Default 1500. */
  timeoutMs?: number;
  /** Most candidates returned. Default 5. */
  maxResults?: number;
  /** Cache lifetime per query prefix. Default 30 minutes. */
  cacheTtlMs?: number;
};

export type ThinSubjectSourceOptions = {
  enabled?: boolean;
  /** A live topic is thin below this many model-classified turns. Default 3. */
  thinTurnMax?: number;
  /** Subject rows read from the ledger. Default 6. */
  maxRows?: number;
  /** Deadline for the whole probe lane. Default 3000. */
  timeoutMs?: number;
  /** Most hits kept. Default 2. */
  maxHits?: number;
};

export type RecallSourcesOptions = {
  wisdom?: WisdomSourceOptions;
  thinSubjects?: ThinSubjectSourceOptions;
};

/** The part of HindsightClient these sources use (tags pass straight to the server). */
export type RecallSourceClient = {
  recall(
    bankId: string,
    query: string,
    options?: {
      maxTokens?: number;
      budget?: "low" | "mid" | "high";
      tags?: string[];
      tagsMatch?: "any" | "all" | "any_strict" | "all_strict" | "exact";
      signal?: AbortSignal;
    }
  ): Promise<{ results?: Array<Record<string, unknown>> } | undefined>;
};

export type ThinSubjectRow = { topic: string; subject: string; object: string };
export type ThinSubjectQuery = { topic: string; subject: string; query: string; kind: string };

export function sourceEnabled(options: { enabled?: boolean } | undefined): boolean {
  return options?.enabled !== false;
}

function resultText(r: Record<string, unknown>): string {
  const t = r.text ?? r.content;
  return typeof t === "string" ? t : "";
}

function resultId(r: Record<string, unknown>, fallback: string): string {
  return typeof r.id === "string" && r.id ? r.id : fallback;
}

async function withDeadline<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`recall source timed out after ${ms}ms`, "TimeoutError"));
      resolve(undefined);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal).catch(() => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const wisdomCache = new Map<string, { at: number; candidates: RecallSourceCandidate[] }>();

/** Test seam: forget cached wisdom. */
export function clearWisdomCache(): void {
  wisdomCache.clear();
}

export async function wisdomCandidates(
  client: RecallSourceClient,
  bank: string,
  query: string,
  options: WisdomSourceOptions | undefined,
  now: () => number = Date.now
): Promise<RecallSourceCandidate[]> {
  if (!sourceEnabled(options)) return [];
  const targetBank = options?.bank?.trim() || bank;
  const q = query.trim().slice(0, 400);
  if (!targetBank || !q) return [];
  const tag = options?.tag?.trim() || "type:derived_principles";
  const ttl = options?.cacheTtlMs ?? 30 * 60 * 1000;
  const max = options?.maxResults ?? 5;
  const key = `${targetBank}\u0000${q.slice(0, 200)}`;
  const hit = wisdomCache.get(key);
  if (hit && now() - hit.at < ttl) return hit.candidates;
  const response = await withDeadline(options?.timeoutMs ?? 1500, (signal) =>
    client.recall(targetBank, q, { maxTokens: 1024, budget: "low", tags: [tag], tagsMatch: "any_strict", signal })
  );
  if (!response) return [];
  const candidates = (response.results ?? [])
    .filter((r) => {
      const tags = Array.isArray(r.tags) ? (r.tags as unknown[]) : [];
      return tags.includes(tag) || r.context === "derived_learnings";
    })
    .map((r, i) => ({
      id: resultId(r, `wisdom:${i}`),
      text: resultText(r),
      source: "wisdom" as const,
      detail: targetBank,
      result: r,
    }))
    .filter((c) => c.text)
    .slice(0, max);
  wisdomCache.set(key, { at: now(), candidates });
  return candidates;
}

/** The probe queries for a session's thin topics, in the order they are tried. */
export function thinSubjectQueries(rows: ThinSubjectRow[]): ThinSubjectQuery[][] {
  const picked: ThinSubjectRow[] = [];
  const perTopic = new Map<string, number>();
  for (const r of rows) {
    const n = perTopic.get(r.topic) ?? 0;
    if (n >= 2) continue;
    if (n === 0 && perTopic.size >= 2) continue;
    perTopic.set(r.topic, n + 1);
    picked.push(r);
  }
  return picked.map((s) => {
    const obj = s.object.trim();
    const forms: ThinSubjectQuery[] = [];
    if (obj) forms.push({ topic: s.topic, subject: s.subject, query: `${s.subject} ${obj}`.slice(0, 140), kind: "pair" });
    forms.push({ topic: s.topic, subject: s.subject, query: s.subject, kind: "subject only" });
    if (obj.split(/\s+/).length >= 4) forms.push({ topic: s.topic, subject: s.subject, query: obj, kind: "object only" });
    return forms.filter((f) => f.query.trim());
  });
}

export async function thinSubjectCandidates(
  client: RecallSourceClient,
  bank: string,
  sessionKey: string | undefined,
  options: ThinSubjectSourceOptions | undefined,
  readThin: (sessionKey: string, thinTurnMax: number, maxRows: number) => ThinSubjectRow[]
): Promise<RecallSourceCandidate[]> {
  if (!sourceEnabled(options) || !sessionKey || !bank) return [];
  let rows: ThinSubjectRow[] = [];
  try {
    rows = readThin(sessionKey, options?.thinTurnMax ?? 3, options?.maxRows ?? 6);
  } catch {
    return [];
  }
  const probes = thinSubjectQueries(rows);
  if (probes.length === 0) return [];
  const hits = await withDeadline(options?.timeoutMs ?? 3000, (signal) =>
    Promise.all(
      probes.map(async (forms) => {
        for (const f of forms) {
          if (signal.aborted) return null;
          try {
            const res = await client.recall(bank, f.query, { maxTokens: 512, budget: "low", signal });
            const first = (res?.results ?? [])[0];
            if (first && resultText(first)) return { form: f, result: first };
          } catch {
            /* try the next form */
          }
        }
        return null;
      })
    )
  );
  const out: RecallSourceCandidate[] = [];
  const seen = new Set<string>();
  for (const h of hits ?? []) {
    if (!h) continue;
    const id = resultId(h.result, `thin:${h.form.topic}:${h.form.subject}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text: resultText(h.result), source: "thin-subject", detail: h.form.query, result: h.result });
    if (out.length >= (options?.maxHits ?? 2)) break;
  }
  return out;
}

/** Both sources at once, de-duplicated by id. */
export async function gatherRecallSources(params: {
  client: RecallSourceClient;
  bank: string;
  query: string;
  sessionKey?: string;
  options?: RecallSourcesOptions;
  readThin: (sessionKey: string, thinTurnMax: number, maxRows: number) => ThinSubjectRow[];
}): Promise<RecallSourceCandidate[]> {
  const [wisdom, thin] = await Promise.all([
    wisdomCandidates(params.client, params.bank, params.query, params.options?.wisdom),
    thinSubjectCandidates(params.client, params.bank, params.sessionKey, params.options?.thinSubjects, params.readThin),
  ]);
  const seen = new Set<string>();
  return [...wisdom, ...thin].filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

function positive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** Plugin-config parser for `recallSources`; an absent block or field keeps the default. */
export function parseRecallSources(raw: unknown): RecallSourcesOptions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, any>;
  const w = r.wisdom && typeof r.wisdom === "object" ? r.wisdom : undefined;
  const t = r.thinSubjects && typeof r.thinSubjects === "object" ? r.thinSubjects : undefined;
  return {
    wisdom: w
      ? {
          enabled: w.enabled !== false,
          bank: typeof w.bank === "string" && w.bank.trim() ? w.bank.trim() : undefined,
          tag: typeof w.tag === "string" && w.tag.trim() ? w.tag.trim() : undefined,
          timeoutMs: positive(w.timeoutMs),
          maxResults: positive(w.maxResults),
          cacheTtlMs: positive(w.cacheTtlMs),
        }
      : undefined,
    thinSubjects: t
      ? {
          enabled: t.enabled !== false,
          thinTurnMax: positive(t.thinTurnMax),
          maxRows: positive(t.maxRows),
          timeoutMs: positive(t.timeoutMs),
          maxHits: positive(t.maxHits),
        }
      : undefined,
  };
}
