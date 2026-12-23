import { describe, expect, it } from "vitest";
import { EnrichTrigger, isDeskSession, resolveEnrichTrigger } from "./enrich-trigger.js";

// Feature register L6: the old plugin's enrich trigger rules (d39dcfad0 index.ts:5911-6040).
const DESK = "agent:main:telegram:group:-100:topic:22";
const cfg = resolveEnrichTrigger(undefined);

describe("enrich trigger rules", () => {
  it("defaults to the old values: 90 s, 6 in flight, 8 turns, desks only", () => {
    expect(cfg).toEqual({ debounceMs: 90_000, maxConcurrent: 6, deltaTurns: 8, deskOnly: true });
  });

  it("serves desk chats only (the channel segment, not the agent segment)", () => {
    expect(isDeskSession("agent:main:main")).toBe(true);
    expect(isDeskSession(DESK)).toBe(true);
    expect(isDeskSession("agent:main:dashboard:x")).toBe(true);
    expect(isDeskSession("agent:main:subagent:abc")).toBe(false);
    expect(isDeskSession("agent:main:cron:job")).toBe(false);
    expect(isDeskSession("agent:gardener:main")).toBe(false);
    expect(isDeskSession("agent:gardener:telegram:group:1")).toBe(false);
    const t = new EnrichTrigger(() => 1_000_000);
    expect(t.decide("agent:main:subagent:abc", cfg, null)).toEqual({ run: false, reason: "not-desk" });
    expect(new EnrichTrigger(() => 1).decide("agent:main:cron:x", { ...cfg, deskOnly: false }, null).run).toBe(true);
  });

  it("debounces per session, and only a real run stamps the window", () => {
    let now = 1_000_000;
    const t = new EnrichTrigger(() => now);
    const same = { newest: ["a"], prevTop: "a", recent: ["a"] };
    // A skipped check does not consume the window...
    expect(t.decide(DESK, cfg, same)).toMatchObject({ run: false, reason: "no-topic-delta" });
    expect(t.decide(DESK, cfg, null)).toMatchObject({ run: true, reason: "no-ledger" });
    t.done();
    now += 89_000;
    expect(t.decide(DESK, cfg, null)).toEqual({ run: false, reason: "debounce" });
    // ...another session is independent...
    expect(t.decide("agent:main:main", cfg, null).run).toBe(true);
    t.done();
    now += 2_000;
    expect(t.decide(DESK, cfg, null).run).toBe(true);
  });

  it("caps runs in flight across sessions until done() releases a slot", () => {
    const t = new EnrichTrigger(() => 5);
    const small = { ...cfg, maxConcurrent: 2 };
    expect(t.decide(`${DESK}1`, small, null).run).toBe(true);
    expect(t.decide(`${DESK}2`, small, null).run).toBe(true);
    expect(t.decide(`${DESK}3`, small, null)).toEqual({ run: false, reason: "cap" });
    t.done();
    expect(t.decide(`${DESK}3`, small, null).run).toBe(true);
    expect(t.running).toBe(2);
  });

  it("fires on a novel topic or a changed top topic, not on a repeat", () => {
    const t = new EnrichTrigger(() => 7);
    const k = (n: number) => `${DESK}:${n}`;
    expect(t.decide(k(1), cfg, { newest: ["b", "a"], prevTop: "a", recent: ["a"] })).toEqual({
      run: true,
      reason: "delta",
      novel: ["b"],
      top: "b",
    });
    expect(t.decide(k(2), cfg, { newest: ["a", "b"], prevTop: "b", recent: ["a", "b"] })).toMatchObject({
      run: true,
      novel: [],
      top: "a",
    });
    expect(t.decide(k(3), cfg, { newest: ["a"], prevTop: "a", recent: ["a", "b"] })).toEqual({
      run: false,
      reason: "no-topic-delta",
      top: "a",
    });
    // An empty newest list (unclassified newest turn) fires like a young session.
    expect(t.decide(k(4), cfg, { newest: [], prevTop: null, recent: [] })).toMatchObject({ run: true, reason: "no-ledger" });
  });
});
