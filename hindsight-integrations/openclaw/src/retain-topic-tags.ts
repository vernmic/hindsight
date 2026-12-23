// Retain topic tags (feature register L12, restored 2026-12-22).
//
// A durable retain drains committed seq ranges of one session. Each range's turns carry the
// topics the marks pass wrote to the session ledger (turn_topics, source 'model'). This tags the
// retain with exactly those topics, as `topic:<slug>`.
//
// Why each tagged retain gets its own document: on the Hindsight server an `update_mode: 'append'`
// that states `tags` replaces the tags of EVERY memory already in that document
// (test_append_with_tags_replaces_the_document_tags). Appending topic tags to the one session
// document therefore stamped the newest window's topics on the whole session: in bank `main` two
// topic tags sat on the same 2,332 memories (finding 12-21). A document per drained range keeps a
// memory's topic tags to the turns it came from. The id is derived from the session document and
// the range, so a retried delivery of the same range replaces its own document and nothing else.
// A retain with no ledger topics (pass not finished yet, ledger closed after a restart, legacy
// captures only) keeps the session-append path unchanged.

import { readTopicsForRanges } from "./session-ledger.js";

export type RetainTopicTagsOptions = {
  /** Default true. False restores the untagged session-append path for every retain. */
  enabled?: boolean;
  /** Most topic tags one retain carries. Default 12. */
  maxTags?: number;
};

export const DEFAULT_RETAIN_TOPIC_TAGS_MAX = 12;

export type SeqRange = { start: number; end: number };

type ReadTopics = (
  sessionKey: string,
  ranges: SeqRange[]
) => { slugs: string[]; uncovered: SeqRange[] };

export function retainTopicTagsEnabled(options: RetainTopicTagsOptions | undefined): boolean {
  return options?.enabled !== false;
}

/** `topic:<slug>` for the model topics of the given ranges' turns, sorted, capped. */
export function topicTagsForRanges(
  sessionKey: string | undefined,
  ranges: SeqRange[],
  options: RetainTopicTagsOptions | undefined,
  read: ReadTopics = readTopicsForRanges
): string[] {
  if (!retainTopicTagsEnabled(options) || !sessionKey || ranges.length === 0) return [];
  let slugs: string[];
  try {
    slugs = read(sessionKey, ranges).slugs;
  } catch {
    return [];
  }
  const max =
    typeof options?.maxTags === "number" && options.maxTags >= 1
      ? Math.floor(options.maxTags)
      : DEFAULT_RETAIN_TOPIC_TAGS_MAX;
  const tags = new Set<string>();
  for (const slug of slugs) {
    if (typeof slug === "string" && slug.trim()) tags.add(`topic:${slug.trim()}`);
  }
  return [...tags].sort().slice(0, max);
}

/** The document-id suffix for one retain's ranges: `range:<first seq>-<last seq>`. */
export function rangeDocumentSuffix(ranges: SeqRange[]): string | undefined {
  if (ranges.length === 0) return undefined;
  const start = Math.min(...ranges.map((r) => r.start));
  const end = Math.max(...ranges.map((r) => r.end));
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return `range:${start}-${end}`;
}
