import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearWisdomCache,
  gatherRecallSources,
  parseRecallSources,
  thinSubjectCandidates,
  thinSubjectQueries,
  wisdomCandidates,
  type RecallSourceClient,
  type ThinSubjectRow,
} from "./recall-sources.js";

// Feature register L5 (wisdom) and L10 (thin-subject probe), restored as candidate sources for
// the Jev recall gate: they return candidates and never inject.

const DESK = "agent:main:telegram:group:-100500:topic:22";

function client(handler: (bank: string, query: string, opts: any) => any): RecallSourceClient & { calls: any[] } {
  const calls: any[] = [];
  return {
    calls,
    recall: vi.fn(async (bank: string, query: string, opts?: any) => {
      calls.push({ bank, query, opts });
      return handler(bank, query, opts);
    }),
  };
}

beforeEach(() => clearWisdomCache());

describe("wisdom candidates", () => {
  it("recalls tagged derived principles from the configured bank, keeps only principles, caches", async () => {
    const c = client(() => ({
      results: [
        { id: "p1", text: "Prefer small reversible steps", tags: ["type:derived_principles"] },
        { id: "x1", text: "temp file note", tags: ["temp"] },
        { id: "p2", text: "Learned rule", context: "derived_learnings" },
      ],
    }));
    const got = await wisdomCandidates(c, "desk-bank", "how do we deploy", { bank: "openclaw" });
    expect(got.map((g) => [g.id, g.source, g.detail])).toEqual([
      ["p1", "wisdom", "openclaw"],
      ["p2", "wisdom", "openclaw"],
    ]);
    expect(c.calls[0].bank).toBe("openclaw");
    expect(c.calls[0].opts).toMatchObject({ tags: ["type:derived_principles"], tagsMatch: "any_strict" });
    await wisdomCandidates(c, "desk-bank", "how do we deploy", { bank: "openclaw" });
    expect(c.calls).toHaveLength(1);
  });

  it("defaults to the turn's bank, is on by default, off when disabled, empty on timeout or error", async () => {
    const ok = client(() => ({ results: [{ id: "p", text: "t", tags: ["type:derived_principles"] }] }));
    expect(await wisdomCandidates(ok, "desk-bank", "q", undefined)).toHaveLength(1);
    expect(ok.calls[0].bank).toBe("desk-bank");
    expect(await wisdomCandidates(ok, "desk-bank", "q2", { enabled: false })).toEqual([]);
    const slow = client(() => new Promise(() => {}));
    expect(await wisdomCandidates(slow, "b", "q3", { timeoutMs: 20 })).toEqual([]);
    const failing = client(() => {
      throw new Error("down");
    });
    expect(await wisdomCandidates(failing, "b", "q4", undefined)).toEqual([]);
  });
});

describe("thin-subject probe", () => {
  const rows: ThinSubjectRow[] = [
    { topic: "t1", subject: "backup job", object: "fails after the nightly restart on vern-ai" },
    { topic: "t1", subject: "restic", object: "" },
    { topic: "t1", subject: "third", object: "x" },
    { topic: "t2", subject: "gateway", object: "slow start" },
    { topic: "t3", subject: "ignored", object: "third topic" },
  ];

  it("keeps the 2 newest topics x 2 subjects and tries pair, subject, then a 4+ word object", () => {
    const q = thinSubjectQueries(rows);
    expect(q.map((forms) => forms[0].subject)).toEqual(["backup job", "restic", "gateway"]);
    expect(q[0].map((f) => f.kind)).toEqual(["pair", "subject only", "object only"]);
    expect(q[1].map((f) => f.kind)).toEqual(["subject only"]);
    expect(q[2].map((f) => f.kind)).toEqual(["pair", "subject only"]);
  });

  it("returns each probe's first hit, at most 2, reading the session's ledger", async () => {
    const c = client((_bank, query) =>
      query === "restic" ? { results: [{ id: "m2", text: "restic repo moved" }] } : query.startsWith("gateway") ? { results: [{ id: "m3", text: "gateway slow" }] } : { results: [] }
    );
    const readThin = vi.fn(() => rows);
    const got = await thinSubjectCandidates(c, "desk-bank", DESK, undefined, readThin);
    expect(readThin).toHaveBeenCalledWith(DESK, 3, 6);
    expect(got.map((g) => [g.id, g.source, g.detail])).toEqual([
      ["m2", "thin-subject", "restic"],
      ["m3", "thin-subject", "gateway slow start"],
    ]);
    expect(c.calls.every((x) => x.bank === "desk-bank")).toBe(true);
  });

  it("is on by default; off, keyless, or past the lane deadline it returns nothing", async () => {
    const hang = client(() => new Promise(() => {}));
    const readThin = () => rows;
    expect(await thinSubjectCandidates(hang, "b", DESK, { timeoutMs: 20 }, readThin)).toEqual([]);
    const c = client(() => ({ results: [{ id: "m", text: "x" }] }));
    expect(await thinSubjectCandidates(c, "b", DESK, { enabled: false }, readThin)).toEqual([]);
    expect(await thinSubjectCandidates(c, "b", undefined, undefined, readThin)).toEqual([]);
    expect(await thinSubjectCandidates(c, "b", DESK, undefined, () => [])).toEqual([]);
  });
});

describe("gather and parse", () => {
  it("merges both sources without duplicate ids", async () => {
    const c = client((bank, query) =>
      bank === "openclaw"
        ? { results: [{ id: "same", text: "principle", tags: ["type:derived_principles"] }] }
        : { results: [{ id: query === "restic" ? "same" : "other", text: "hit" }] }
    );
    const got = await gatherRecallSources({
      client: c,
      bank: "desk-bank",
      query: "q",
      sessionKey: DESK,
      options: { wisdom: { bank: "openclaw" } },
      readThin: () => [
        { topic: "t", subject: "restic", object: "" },
        { topic: "t", subject: "other", object: "" },
      ],
    });
    expect(got.map((g) => [g.id, g.source])).toEqual([
      ["same", "wisdom"],
      ["other", "thin-subject"],
    ]);
  });

  it("parses config: absent block undefined, enabled true unless false, bad numbers dropped", () => {
    expect(parseRecallSources(undefined)).toBeUndefined();
    expect(parseRecallSources({ wisdom: {}, thinSubjects: { enabled: false, timeoutMs: -1, maxHits: 3 } })).toEqual({
      wisdom: { enabled: true, bank: undefined, tag: undefined, timeoutMs: undefined, maxResults: undefined, cacheTtlMs: undefined },
      thinSubjects: { enabled: false, thinTurnMax: undefined, maxRows: undefined, timeoutMs: undefined, maxHits: 3 },
    });
  });
});
