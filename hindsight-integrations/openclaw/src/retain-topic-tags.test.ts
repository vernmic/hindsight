import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETAIN_TOPIC_TAGS_MAX,
  rangeDocumentSuffix,
  retainTopicTagsEnabled,
  topicTagsForRanges,
} from "./retain-topic-tags.js";
import { buildRetainRequest } from "./index.js";

const read =
  (slugs: string[]) => (_key: string, ranges: Array<{ start: number; end: number }>) => ({
    slugs,
    uncovered: ranges.length ? [] : [],
  });

describe("retain topic tags (L12)", () => {
  it("is on unless explicitly disabled", () => {
    expect(retainTopicTagsEnabled(undefined)).toBe(true);
    expect(retainTopicTagsEnabled({})).toBe(true);
    expect(retainTopicTagsEnabled({ enabled: false })).toBe(false);
  });

  it("tags with the ranges' model topics, de-duplicated and sorted", () => {
    const tags = topicTagsForRanges(
      "agent:main:t",
      [{ start: 1, end: 9 }],
      undefined,
      read(["zeta-work", "alpha-fix", "alpha-fix", " "])
    );
    expect(tags).toEqual(["topic:alpha-fix", "topic:zeta-work"]);
  });

  it("caps the tag count", () => {
    const many = Array.from({ length: 30 }, (_, i) => `t${String(i).padStart(2, "0")}`);
    expect(topicTagsForRanges("k", [{ start: 1, end: 2 }], undefined, read(many))).toHaveLength(
      DEFAULT_RETAIN_TOPIC_TAGS_MAX
    );
    expect(
      topicTagsForRanges("k", [{ start: 1, end: 2 }], { maxTags: 3 }, read(many))
    ).toHaveLength(3);
  });

  it("returns nothing when disabled, without a session, without ranges, or when the ledger throws", () => {
    const r = [{ start: 1, end: 2 }];
    expect(topicTagsForRanges("k", r, { enabled: false }, read(["a"]))).toEqual([]);
    expect(topicTagsForRanges(undefined, r, undefined, read(["a"]))).toEqual([]);
    expect(topicTagsForRanges("k", [], undefined, read(["a"]))).toEqual([]);
    expect(
      topicTagsForRanges("k", r, undefined, () => {
        throw new Error("ledger closed");
      })
    ).toEqual([]);
  });

  it("names the document by the first and last seq of the drained ranges", () => {
    expect(
      rangeDocumentSuffix([
        { start: 40, end: 52 },
        { start: 12, end: 30 },
      ])
    ).toBe("range:12-52");
    expect(rangeDocumentSuffix([])).toBeUndefined();
  });

  it("a suffixed retain gets its own document in replace mode, with per-call metadata", () => {
    const ctx = {
      agentId: "main",
      sessionKey: "agent:main:telegram:group:-100:topic:7",
      messageProvider: "telegram",
    };
    const base = buildRetainRequest("[]", 2, ctx as never, {} as never, 0, {
      appendSupported: true,
    });
    const own = buildRetainRequest("[]", 2, ctx as never, {} as never, 0, {
      appendSupported: true,
      documentSuffix: "range:12-52",
      tags: ["topic:alpha-fix"],
    });
    expect(base.updateMode).toBe("append");
    expect(own.documentId).toBe(`${base.documentId}:range:12-52`);
    expect(own.updateMode).toBeUndefined();
    expect(own.tags).toEqual(["topic:alpha-fix"]);
    expect(own.metadata?.message_count).toBe("2");
    // The session document itself is never sent tags by this path.
    expect(base.tags).toBeUndefined();
  });
});
