import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./index.js";
import { resolveJevRecallGate } from "./jev-recall-gate.js";
import {
  RecallFiringCache,
  RecallTriggerTracker,
  buildQueryCandidates,
  buildQueryChoiceQuestions,
  chooseRecallQuery,
  getTopicDerivations,
  latestReasoning,
  setTopicDerivationsProvider,
} from "./jev-recall-query.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

const KEY = "test-key-not-real";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const choiceReply = (fwd: Record<string, number>, rev: Record<string, number>) =>
  json({
    answers: { fwd: { type: "choice", probabilities: fwd }, rev: { type: "choice", probabilities: rev } },
    model: "typesafe/jev-1.13-20260917",
    usage: { input_tokens: 50 },
  });

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (...blocks: Array<Record<string, unknown>>) => ({ role: "assistant", content: blocks });

describe("latestReasoning", () => {
  it("reads the newest assistant message's thinking or reasoning blocks", () => {
    expect(
      latestReasoning([
        assistant({ type: "thinking", thinking: "old" }),
        user("hi"),
        assistant({ type: "thinking", thinking: "first" }, { type: "reasoning", text: "second" }, { type: "text", text: "x" }),
      ])
    ).toBe("first\n\nsecond");
  });
  it("is null when the newest assistant message carries no reasoning", () => {
    expect(latestReasoning([assistant({ type: "thinking", thinking: "old" }), assistant({ type: "toolCall", name: "exec" })])).toBeNull();
    expect(latestReasoning([user("only")])).toBeNull();
  });
});

describe("RecallTriggerTracker", () => {
  const base = [user("fix it"), assistant({ type: "thinking", thinking: "previous turn" })];
  it("fires at a turn start, not on a tool-call rebuild, again on new reasoning, once per reasoning", () => {
    const t = new RecallTriggerTracker();
    const d = (firstBuildOfRun: boolean, messages: unknown[], userText = "fix it") =>
      t.decide("turn-and-reasoning", "s", { firstBuildOfRun, userText, messages });
    expect(d(true, base)).toEqual({ fire: true, trigger: "turn-start" });
    expect(d(false, [...base, assistant({ type: "toolCall", name: "exec" })])).toEqual({ fire: false });
    const withReasoning = [...base, assistant({ type: "thinking", thinking: "check the liveness probe" })];
    expect(d(false, withReasoning)).toEqual({ fire: true, trigger: "reasoning", reasoning: "check the liveness probe" });
    expect(d(false, withReasoning)).toEqual({ fire: false });
    expect(d(false, withReasoning, "a new message")).toEqual({ fire: true, trigger: "turn-start" });
    expect(d(true, withReasoning, "a new message")).toEqual({ fire: true, trigger: "turn-start" });
  });
  it("every-build always fires; no session key keeps the old behaviour", () => {
    const t = new RecallTriggerTracker();
    expect(t.decide("every-build", "s", { firstBuildOfRun: false, userText: "x", messages: [] })).toEqual({ fire: true, trigger: "every-build" });
    expect(t.decide("turn-and-reasoning", undefined, { firstBuildOfRun: false, userText: "x", messages: [] }).fire).toBe(true);
  });
});

describe("RecallFiringCache", () => {
  it("reuses a session's firing for the same key within the TTL, and forgets rejected or dropped ones", async () => {
    let now = 1_000;
    const cache = new RecallFiringCache<string>(60_000, () => now);
    const first = Promise.resolve("injected");
    cache.set("s", "k", first);
    expect(cache.get("s", "k")).toBe(first);
    expect(cache.get("s", "other")).toBeNull();
    expect(cache.get("t", "k")).toBeNull();
    now += 60_001;
    expect(cache.get("s", "k")).toBeNull();
    const failed = Promise.reject(new Error("x"));
    cache.set("s", "k", failed);
    await failed.catch(() => {});
    await Promise.resolve();
    expect(cache.get("s", "k")).toBeNull();
    const kept = Promise.resolve("y");
    cache.set("s", "k", kept);
    cache.drop("s", Promise.resolve("not it"));
    expect(cache.get("s", "k")).toBe(kept);
    cache.drop("s", kept);
    expect(cache.get("s", "k")).toBeNull();
  });
});

describe("query candidates and choice", () => {
  const gate = resolveJevRecallGate({ apiKey: KEY }, {});
  it("orders message, topics, reasoning and drops duplicates", () => {
    const c = buildQueryCandidates({ message: "msg", derivations: ["Topic A", "msg", " topic a "], reasoning: "think" });
    expect(c.map((x) => [x.key, x.source, x.text])).toEqual([
      ["q0", "message", "msg"],
      ["q1", "topic", "Topic A"],
      ["q2", "reasoning", "think"],
    ]);
  });
  it("asks the same Choice forward with skip last and fully reversed", () => {
    const { fwd, rev } = buildQueryChoiceQuestions(buildQueryCandidates({ message: "m", derivations: ["t"] }));
    expect(Object.keys(fwd.criteria)).toEqual(["q0", "q1", "skip"]);
    expect(Object.keys(rev.criteria)).toEqual(["skip", "q1", "q0"]);
    expect(fwd.criteria.q1).toBe("Search for: t");
  });
  it("averages both orders, so a first-option lean alone does not decide", async () => {
    const cands = buildQueryCandidates({ message: "m", derivations: ["t"] });
    const fetchMock = vi.fn(async () => choiceReply({ q0: 0.55, q1: 0.4, skip: 0.05 }, { skip: 0.05, q1: 0.75, q0: 0.2 }));
    const got = await chooseRecallQuery(gate, "state", cands, { fetch: fetchMock as typeof fetch });
    expect(got.choice?.key).toBe("q1");
    expect(got.probabilities.q1).toBeCloseTo(0.575);
    expect(got.forward).toEqual({ q0: 0.55, q1: 0.4, skip: 0.05 });
    expect(got.reversed).toEqual({ q0: 0.2, q1: 0.75, skip: 0.05 });
  });
  it("skips only when the averaged p(skip) reaches skipAbove (0.7), else the best search option", async () => {
    const cands = buildQueryCandidates({ message: "m", derivations: ["t"] });
    const ask = (g: typeof gate, fwd: Record<string, number>, rev: Record<string, number>) =>
      chooseRecallQuery(g, "s", cands, { fetch: (async () => choiceReply(fwd, rev)) as typeof fetch });
    // Plurality skip (0.65) is not enough: the best search option wins.
    const plural = await ask(gate, { q0: 0.15, q1: 0.2, skip: 0.65 }, { skip: 0.65, q1: 0.2, q0: 0.15 });
    expect(plural.choice?.key).toBe("q1");
    expect((await ask(gate, { q0: 0.1, q1: 0.2, skip: 0.7 }, { skip: 0.7, q1: 0.2, q0: 0.1 })).choice).toBeNull();
    const looser = resolveJevRecallGate({ apiKey: KEY, skipAbove: 0.6 }, {});
    expect((await ask(looser, { q0: 0.15, q1: 0.2, skip: 0.65 }, { skip: 0.65, q1: 0.2, q0: 0.15 })).choice).toBeNull();
  });
  it("throws on a missing option", async () => {
    const cands = buildQueryCandidates({ message: "m" });
    await expect(
      chooseRecallQuery(gate, "t", cands, { fetch: (async () => choiceReply({ q0: 1 }, { q0: 1 })) as typeof fetch })
    ).rejects.toThrow("missing option skip");
  });
  it("never lets a failing derivations provider cost the turn", async () => {
    setTopicDerivationsProvider(async () => {
      throw new Error("ledger locked");
    });
    expect(await getTopicDerivations("s")).toEqual([]);
    setTopicDerivationsProvider(null);
    expect(await getTopicDerivations("s")).toEqual([]);
  });
});

describe("recall hook: trigger and Jev query choice", () => {
  let service: ServiceConfig;
  let hooks: Map<string, Parameters<MoltbotPluginAPI["on"]>[1]>;
  let directory: string;
  let choose: (fwdKeys: string[]) => Response;
  let jevDown = false;
  const queries: Array<Record<string, { criteria: Record<string, string> }>> = [];
  const states: string[] = [];
  const pool = { results: [{ id: "m-a", text: "Alpha memory", type: "observation" as const }] };
  const logFile = () => join(directory, "jev.jsonl");
  const logged = () => readFileSync(logFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  let session = 0;
  let ctx: PluginHookAgentContext;

  beforeEach(async () => {
    session += 1;
    ctx = { agentId: "main", sessionKey: `agent:main:telegram:group:-1:topic:q${session}`, messageProvider: "telegram", channelId: "c", senderId: "u" };
    directory = mkdtempSync(join(tmpdir(), "hindsight-jev-query-"));
    hooks = new Map();
    queries.length = 0;
    states.length = 0;
    jevDown = false;
    // Default: Jev picks the message.
    choose = (keys) => choiceReply(Object.fromEntries(keys.map((k) => [k, k === "q0" ? 0.8 : 0.1])), Object.fromEntries(keys.map((k) => [k, k === "q0" ? 0.8 : 0.1])));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!String(url).endsWith("/v1/systemone")) return json({ api_version: "0.10.0", features: { store_document_text: true } });
        if (jevDown) return new Response("down", { status: 503 });
        const body = JSON.parse(String(init?.body));
        states.push(body.state);
        if (body.questions.fwd) {
          queries.push(body.questions);
          return choose(Object.keys(body.questions.fwd.criteria));
        }
        return json({ answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { type: "noul", noul: 0.9 }])) });
      })
    );
    const api: MoltbotPluginAPI = {
      config: {
        plugins: {
          entries: {
            "hindsight-openclaw": {
              config: {
                hindsightApiUrl: "http://localhost:8888",
                bankId: "test-bank",
                dynamicBankId: false,
                autoRecall: true,
                autoRetain: false,
                recallTimeoutMs: 1000,
                retainQueuePath: join(directory, "queue.jsonl"),
                logLevel: "error",
                jevRecallGate: { apiKey: KEY, logPath: logFile(), shadowModel: "" },
                recallSources: { wisdom: { enabled: false }, thinSubjects: { enabled: false } },
              },
            },
          },
        },
      },
      registerService: (registered) => {
        service = registered;
      },
      on: (name, handler) => {
        hooks.set(name, handler);
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    plugin(api);
    await service.start();
  });
  afterEach(async () => {
    setTopicDerivationsProvider(null);
    await service.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });
  const msg = "How did we fix the gateway liveness?";
  const build = (messages: unknown[]) =>
    hooks.get("before_prompt_build")!({ currentUserMessage: msg, messages: [...messages, user(msg)] }, ctx);

  it("recalls at the turn start and not on a plain tool-call rebuild", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const first = (await build([])) as { prependContext: string };
    expect(first.prependContext).toContain("Alpha memory");
    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall.mock.calls[0][1]).toBe(msg);
    expect(await build([assistant({ type: "toolCall", name: "exec" })])).toBeUndefined();
    expect(recall).toHaveBeenCalledTimes(1);
  });

  it("recalls on new reasoning and offers it as a query candidate", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    await build([]);
    choose = (keys) => {
      const pick = keys.find((k) => k !== "skip" && k !== "q0") ?? "q0";
      const p = Object.fromEntries(keys.map((k) => [k, k === pick ? 0.9 : 0.05]));
      return choiceReply(p, p);
    };
    const out = (await build([assistant({ type: "thinking", thinking: "check the health probe history" })])) as { prependContext: string };
    expect(out.prependContext).toContain("Alpha memory");
    // The chosen reasoning plus the message, searched in parallel.
    expect(recall).toHaveBeenCalledTimes(3);
    expect(Object.values(queries[1].fwd.criteria)).toContain("Search for: check the health probe history");
    expect(recall.mock.calls[1][1]).toBe("check the health probe history");
    expect(recall.mock.calls[2][1]).toBe(msg);
    const q = logged().filter((d) => d.kind === "query");
    expect(q.map((d) => d.trigger)).toEqual(["turn-start", "reasoning"]);
    // The reasoning recall's state carries the reasoning as the current step, for every phase.
    const reasoningStates = states.filter((st) => st.includes("Current step (assistant reasoning):\ncheck the health probe history"));
    expect(reasoningStates.length).toBeGreaterThanOrEqual(2);
    expect(states[0]).not.toContain("Current step");
  });

  it("shares one turn id across the query, select and repeat lines of a firing, and logs both query vectors", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m-a", text: "Alpha memory", type: "observation" },
        { id: "m-b", text: "Bravo memory", type: "observation" },
      ],
    } as never);
    await build([]);
    const next = "And what about the liveness probe history?";
    await hooks.get("before_prompt_build")!({ currentUserMessage: next, messages: [user(msg), assistant({ type: "text", text: "reply" }), user(next)] }, ctx);
    const lines = logged();
    expect(lines.map((d) => d.kind)).toEqual(["query", "select", "repeat", "query", "select", "repeat"]);
    expect(new Set(lines.slice(0, 3).map((d) => d.turnId)).size).toBe(1);
    expect(lines[3].turnId).not.toBe(lines[0].turnId);
    expect(new Set(lines.slice(0, 3).map((d) => d.state.hash)).size).toBe(1);
    expect(lines[0].probabilities).toEqual({
      forward: { q0: 0.8, skip: 0.1 },
      reversed: { q0: 0.8, skip: 0.1 },
      average: { q0: 0.8, skip: 0.1 },
    });
    expect(lines[0].skipAbove).toBe(0.7);
    expect(lines[0].versions.questionHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("searches when skip has the plurality but stays under skipAbove", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    choose = (keys) => {
      const p = Object.fromEntries(keys.map((k) => [k, k === "skip" ? 0.6 : 0.4]));
      return choiceReply(p, p);
    };
    const out = (await build([])) as { prependContext: string };
    expect(out.prependContext).toContain("Alpha memory");
    expect(recall.mock.calls[0][1]).toBe(msg);
    expect(logged()[0].outcome).toBe("chosen");
  });

  it("reuses the first firing's result when the same message starts a turn again within a minute", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const first = (await build([])) as { prependContext: string };
    const jevCalls = () => (fetch as unknown as { mock: { calls: Array<[string]> } }).mock.calls.filter(([u]) => String(u).endsWith("/v1/systemone")).length;
    const jevBefore = jevCalls();
    // The run ends without a retain; the same message starts the next run (C7's double recall).
    await hooks.get("agent_end")!({ messages: [] }, ctx);
    const second = (await build([])) as { prependContext: string };
    expect(second).toEqual(first);
    expect(recall).toHaveBeenCalledTimes(1);
    expect(jevCalls()).toBe(jevBefore);
    expect(logged().filter((d) => d.kind === "query")).toHaveLength(1);
    // A reasoning rebuild is a new firing, never reused.
    await build([assistant({ type: "thinking", thinking: "look at the probe" })]);
    expect(logged().filter((d) => d.kind === "query")).toHaveLength(2);
  });

  it("injects nothing when Jev chooses skip", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    choose = (keys) => {
      const p = Object.fromEntries(keys.map((k) => [k, k === "skip" ? 0.9 : 0.1]));
      return choiceReply(p, p);
    };
    expect(await build([])).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    const [d] = logged();
    expect([d.kind, d.outcome]).toEqual(["query", "skip"]);
  });

  it("searches for a chosen topic derivation", async () => {
    setTopicDerivationsProvider(async (key) => (key === ctx.sessionKey ? ["gateway watchdog restart history"] : []));
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    choose = (keys) => {
      const p = Object.fromEntries(keys.map((k) => [k, k === "q1" ? 0.9 : 0.05]));
      return choiceReply(p, p);
    };
    recall.mockImplementation((async (_bank: string, query: string) =>
      query === msg
        ? { results: [{ id: "m-msg", text: "Message-only memory", type: "observation" }] }
        : pool) as never);
    const out = (await build([])) as { prependContext: string } | undefined;
    expect(recall.mock.calls[0][1]).toBe("gateway watchdog restart history");
    // The message is searched as well, and its results join the judged pool.
    expect(recall.mock.calls[1][1]).toBe(msg);
    const select = logged().find((d: { kind: string }) => d.kind === "select");
    expect(select.candidates.map((c: { id: string }) => c.id)).toContain("m-msg");
    void out;
    expect(logged()[0].candidates.map((c: { source: string }) => c.source)).toEqual(["message", "topic", "skip"]);
  });

  it("falls back to the message and normal recall when Jev fails", async () => {
    jevDown = true;
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const out = (await build([])) as { prependContext: string };
    expect(recall.mock.calls[0][1]).toBe(msg);
    expect(out.prependContext).toContain("Alpha memory");
    expect(logged().map((d) => [d.kind, d.outcome])).toEqual([
      ["query", "fallback"],
      ["select", "fallback"],
    ]);
  });

  it("keeps plugin steering messages out of the Jev state and the trigger", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const decide = vi.spyOn(RecallTriggerTracker.prototype, "decide");
    const advisor = {
      role: "user",
      content: "ADVISOR: stop retrying the same search",
      __openclaw: { pluginSteering: { pluginId: "advisor" } },
    };
    await build([user("earlier question"), advisor, assistant({ type: "text", text: "earlier answer" })]);
    expect(recall).toHaveBeenCalled();
    const sentState = states.join("\n");
    expect(sentState).toContain("earlier answer");
    expect(sentState).not.toContain("ADVISOR");
    const input = decide.mock.calls[0]?.[2] as { messages?: unknown[] } | undefined;
    expect(JSON.stringify(input?.messages ?? [])).toContain("earlier answer");
    expect(JSON.stringify(input?.messages ?? [])).not.toContain("ADVISOR");
  });

  it("strips host media and external-content markers from the recall query and the Jev state", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const raw =
      'Look at this [media attached: 1/1: C:/tmp/photo.png (image/png)] <<<EXTERNAL_UNTRUSTED_CONTENT id="abc">>>\nSource: chat\n---\nThe gateway keeps dropping ticks\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="abc">>>';
    await hooks.get("before_prompt_build")!({ currentUserMessage: raw, messages: [user(raw)] }, ctx);
    const used = recall.mock.calls.map((c: any[]) => c[1]).join("\n");
    expect(used).toContain("The gateway keeps dropping ticks");
    expect(used).not.toContain("media attached");
    expect(used).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    const sentState = states.join("\n");
    expect(sentState).toContain("The gateway keeps dropping ticks");
    expect(sentState).not.toContain("media attached");
    expect(sentState).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    expect(JSON.stringify(queries)).not.toContain("media attached");
    expect(JSON.stringify(queries)).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
  });

  it("strips host markers from new reasoning before it becomes a query candidate and the Jev state", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    await build([]);
    choose = (keys) => {
      const pick = keys.find((k) => k !== "skip" && k !== "q0") ?? "q0";
      const p = Object.fromEntries(keys.map((k) => [k, k === pick ? 0.9 : 0.05]));
      return choiceReply(p, p);
    };
    const thinking =
      'Checking [media attached: 1/1: C:/tmp/probe.png (image/png)] <<<EXTERNAL_UNTRUSTED_CONTENT id="r1">>>\nSource: chat\n---\nthe watchdog probe history\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="r1">>>';
    const out = (await build([assistant({ type: "thinking", thinking })])) as
      | { prependContext?: string }
      | undefined;
    expect(out?.prependContext).toContain("Alpha memory");
    const used = recall.mock.calls.map((c: any[]) => c[1]).join("\n");
    expect(used).toContain("the watchdog probe history");
    expect(used).not.toContain("media attached");
    expect(used).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    expect(JSON.stringify(queries)).toContain("the watchdog probe history");
    expect(JSON.stringify(queries)).not.toContain("media attached");
    expect(JSON.stringify(queries)).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    const sentState = states.join("\n");
    expect(sentState).toContain("the watchdog probe history");
    expect(sentState).not.toContain("media attached");
    expect(sentState).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
  });

  it("strips host markers from a chosen topic derivation", async () => {
    setTopicDerivationsProvider(async (key) =>
      key === ctx.sessionKey
        ? [
            'gateway [media attached: 1/1: C:/tmp/probe.png (image/png)] <<<EXTERNAL_UNTRUSTED_CONTENT id="d1">>>\nSource: chat\n---\nwatchdog restart history\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="d1">>>',
          ]
        : []
    );
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    choose = (keys) => {
      const p = Object.fromEntries(keys.map((k) => [k, k === "q1" ? 0.9 : 0.05]));
      return choiceReply(p, p);
    };
    await build([]);
    const used = recall.mock.calls.map((c: any[]) => c[1]).join("\n");
    expect(used).toContain("watchdog restart history");
    expect(used).not.toContain("media attached");
    expect(used).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    expect(JSON.stringify(queries)).not.toContain("media attached");
    expect(JSON.stringify(queries)).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
  });
});
