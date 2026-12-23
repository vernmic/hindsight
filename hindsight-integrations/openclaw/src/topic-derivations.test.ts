import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAllLedgers, configureSessionLedger, openSessionLedger } from "./session-ledger.js";
import {
  parseDerivations,
  readTopicDerivations,
  readTopicDerivationsFromDb,
  resolveTopicDerivations,
  runTopicDerivations,
  topicsMissingDerivationsFromDb,
  writeTopicDerivationsToDb,
} from "./topic-derivations.js";

// Vern 2026-12-20 (P0 pass 2, Q4): about 3 uncorrelated derivations per topic, stored on the topic,
// static once set; recall reads the 2 newest live topics' derivations.
const KEY = "agent:main:telegram:group:-100:topic:22";
const dirs: string[] = [];
afterEach(() => {
  closeAllLedgers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function ledger() {
  const root = mkdtempSync(join(tmpdir(), "topic-deriv-"));
  dirs.push(root);
  configureSessionLedger(root);
  const open = openSessionLedger(KEY, "main", join(root, "host.sqlite"), () => {});
  if (!open.ok) throw new Error(open.reason);
  const db = open.db;
  db.exec(
    "INSERT INTO turns (turn_id, session_id, seq_start, seq_end, gen, advancement_key, committed_at) VALUES " +
      "(1,'s',1,2,'g','k1',1),(2,'s',3,4,'g','k2',2),(3,'s',5,6,'g','k3',3)"
  );
  const topic = (id: number, slug: string, seq: number, terminal: number | null = null) =>
    db
      .prepare(
        "INSERT INTO topics (topic_id, slug, label, first_seen_seq, last_seen_seq, last_seen_at, digest, terminal_at) VALUES (?,?,?,?,?,?,?,?)"
      )
      .run(id, slug, slug.replace(/-/g, " "), seq, seq, seq, `digest of ${slug}`, terminal);
  topic(1, "old-topic", 1);
  topic(2, "mid-topic", 3);
  topic(3, "new-topic", 5);
  topic(4, "closed-topic", 6, 99);
  for (const [turn, t] of [[1, 1], [2, 2], [3, 3], [3, 4]]) {
    db.prepare("INSERT INTO turn_topics (turn_id, topic_id, class, source) VALUES (?,?,'topic','model')").run(turn, t);
  }
  return db;
}

describe("topic derivations", () => {
  it("defaults on: 3 per topic, 2 topics a run", () => {
    expect(resolveTopicDerivations(undefined)).toEqual({ enabled: true, perTopic: 3, maxTopicsPerRun: 2 });
    expect(resolveTopicDerivations({ enabled: false }).enabled).toBe(false);
  });

  it("parses the model's JSON array, dedupes and caps", () => {
    expect(parseDerivations('Sure:\n["a b", "A  B", "c", "d"]', 2)).toEqual(["a b", "c"]);
    expect(parseDerivations("no array here", 3)).toEqual([]);
    expect(parseDerivations('[1, "x"]', 3)).toEqual(["x"]);
  });

  it("writes live topics newest first, keeps the first set, and the reader returns the 2 newest", async () => {
    const db = ledger();
    expect(readTopicDerivations(KEY)).toEqual([]); // no table yet reads as nothing
    expect(topicsMissingDerivationsFromDb(db, 5).map((t) => t.slug)).toEqual(["new-topic", "mid-topic", "old-topic"]);
    const llm = vi.fn(async (_s: string, user: string) => ({
      text: JSON.stringify([`${user.split("\n")[1]} q1`, "q2", "q3"]),
      model: "flash",
    }));
    const r = await runTopicDerivations({ db, sessionKey: KEY, cfg: resolveTopicDerivations(undefined), llm });
    expect(r.written).toEqual(["new-topic", "mid-topic"]);
    expect(llm).toHaveBeenCalledTimes(2);
    const read = readTopicDerivations(KEY);
    expect(read.map((t) => t.slug)).toEqual(["new-topic", "mid-topic"]);
    expect(read[0].derivations).toEqual(["Topic: new topic q1", "q2", "q3"]);
    // Static once set: a second write for the same topic is ignored.
    expect(writeTopicDerivationsToDb(db, "new-topic", ["other"], null)).toBe(false);
    expect(readTopicDerivationsFromDb(db, 1)[0].derivations[0]).toBe("Topic: new topic q1");
    // The next run derives only what is still missing; the terminal topic never.
    const r2 = await runTopicDerivations({ db, sessionKey: KEY, cfg: resolveTopicDerivations(undefined), llm });
    expect(r2.written).toEqual(["old-topic"]);
    expect(topicsMissingDerivationsFromDb(db, 5)).toEqual([]);
  });

  it("a failing or empty answer writes nothing and is retried next time", async () => {
    const db = ledger();
    const bad = await runTopicDerivations({
      db,
      sessionKey: KEY,
      cfg: resolveTopicDerivations({ maxTopicsPerRun: 1 }),
      llm: async () => ({ text: "I cannot" }),
    });
    expect(bad).toEqual({ written: [], failed: ["new-topic"] });
    const thrown = await runTopicDerivations({
      db,
      sessionKey: KEY,
      cfg: resolveTopicDerivations({ maxTopicsPerRun: 1 }),
      llm: async () => {
        throw new Error("down");
      },
    });
    expect(thrown.failed).toEqual(["new-topic"]);
    expect(topicsMissingDerivationsFromDb(db, 1)[0].slug).toBe("new-topic");
  });

  it("skips a topic another run is already deriving", async () => {
    const db = ledger();
    const inFlight = new Set([`${KEY}\u0000new-topic`]);
    const llm = vi.fn(async () => ({ text: '["x","y","z"]' }));
    const r = await runTopicDerivations({ db, sessionKey: KEY, cfg: resolveTopicDerivations(undefined), llm, inFlight });
    expect(r.written).toEqual(["mid-topic"]);
  });
});
