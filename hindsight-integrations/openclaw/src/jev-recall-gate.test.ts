import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./index.js";
import {
  JEV_RECALL_QUESTION,
  JevError,
  REPEAT_INSTRUCTIONS,
  REPEAT_STATE,
  buildJevRecallState,
  memoryAgeDays,
  memoryAgePrefix,
  memoryForJev,
  recentConversation,
  JevTurnBudget,
  askSystemOne,
  buildJevRecallQuestions,
  countUnanswered,
  isRetryableJevError,
  judgeMemories,
  jevRecallGateActive,
  parseJevErrorType,
  parseRetryAfter,
  readNouls,
  resolveJevRecallGate,
  selectByNoul,
  selectDistinct,
  splitJevRequests,
} from "./jev-recall-gate.js";
import { clearWisdomCache } from "./recall-sources.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

const KEY = "test-key-not-real";

function jevReply(nouls: Record<string, number>, extra: Record<string, unknown> = {}) {
  const answers = Object.fromEntries(Object.entries(nouls).map(([k, n]) => [k, { type: "noul", noul: n }]));
  return new Response(JSON.stringify({ answers, model: "typesafe/jev-1.13-20260917", usage: { input_tokens: 100 }, ...extra }), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("resolveJevRecallGate", () => {
  it("is on by default and takes the key from OPENROUTER_API_KEY", () => {
    const gate = resolveJevRecallGate(undefined, { OPENROUTER_API_KEY: KEY });
    expect(gate.enabled).toBe(true);
    expect(gate.apiKey).toBe(KEY);
    expect(gate.threshold).toBe(0.5);
    expect(gate.maxMemories).toBe(5);
    expect(jevRecallGateActive(gate)).toBe(true);
  });
  it("is inert without a credential and off when explicitly disabled", () => {
    expect(jevRecallGateActive(resolveJevRecallGate({}, {}))).toBe(false);
    expect(jevRecallGateActive(resolveJevRecallGate({ enabled: false, apiKey: KEY }, {}))).toBe(false);
  });
  it("rejects out-of-range numbers and keeps defaults", () => {
    const gate = resolveJevRecallGate({ threshold: 2, maxMemories: 0, timeoutMs: 5, baseUrl: "https://x.test/api/" }, {});
    expect(gate.threshold).toBe(0.5);
    expect(gate.maxMemories).toBe(5);
    expect(gate.timeoutMs).toBe(4000);
    expect(gate.baseUrl).toBe("https://x.test/api");
  });
});

describe("new gate keys", () => {
  it("defaults skipAbove 0.7, turnBudgetMs 4000 and the 1.16 shadow; an empty shadowModel disables it", () => {
    const gate = resolveJevRecallGate({ apiKey: KEY }, {});
    expect([gate.skipAbove, gate.turnBudgetMs, gate.shadowModel]).toEqual([0.7, 4000, "typesafe/jev-1.16-20261216"]);
    expect(resolveJevRecallGate({ shadowModel: "" }, {}).shadowModel).toBe("");
    const bad = resolveJevRecallGate({ skipAbove: 1.5, turnBudgetMs: 10 }, {});
    expect([bad.skipAbove, bad.turnBudgetMs]).toEqual([0.7, 4000]);
  });
});

describe("readNouls (C9)", () => {
  it("turns out-of-range and non-finite answers into null, never clamps, and counts them", () => {
    const nouls = readNouls(
      { a: { noul: 0.4 }, b: { noul: 1.2 }, c: { noul: -0.1 }, d: { noul: Number.NaN }, e: { noul: "0.5" }, f: { noul: 1 } },
      ["a", "b", "c", "d", "e", "f", "g"]
    );
    expect(nouls).toEqual([0.4, null, null, null, null, 1, null]);
    expect(countUnanswered(nouls)).toBe(5);
  });
});

describe("Jev errors, retry and the turn budget", () => {
  const gate = resolveJevRecallGate({ apiKey: KEY }, {});
  const q = { m0: { type: "noul", instructions: { task: "t", memory: "x" } } };
  const err = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

  it("reads error_type nested in error.message JSON, at the top level, or not at all", () => {
    expect(parseJevErrorType(JSON.stringify({ error: { code: 503, message: JSON.stringify({ error_type: "provider_overloaded" }) } }))).toBe(
      "provider_overloaded"
    );
    expect(parseJevErrorType({ error: { message: 'Provider returned error: {"error":{"error_type":"rate_limit_exceeded"}}' } })).toBe(
      "rate_limit_exceeded"
    );
    expect(parseJevErrorType({ error_type: "max_tokens_exceeded" })).toBe("max_tokens_exceeded");
    expect(parseJevErrorType("<html>bad gateway</html>")).toBeNull();
    expect(parseJevErrorType({ error: { error_type: "sk-or-v1 key here" } })).toBeNull();
  });
  it("parses Retry-After seconds, dates and retry-after-ms", () => {
    expect(parseRetryAfter(new Headers({ "retry-after": "2" }))).toBe(2000);
    expect(parseRetryAfter(new Headers({ "retry-after-ms": "150" }))).toBe(150);
    expect(parseRetryAfter(new Headers({ "retry-after": new Date(10_000).toUTCString() }), 7_000)).toBe(3000);
    expect(parseRetryAfter(new Headers())).toBeNull();
  });
  it("classifies retryable replies: 408/429/5xx and transient error_type, never another 4xx", () => {
    for (const s of [408, 429, 500, 502, 503, 520, 524, 529]) expect(isRetryableJevError(new JevError("x", { status: s }))).toBe(true);
    for (const s of [400, 401, 402, 403, 404, 413, 422]) expect(isRetryableJevError(new JevError("x", { status: s }))).toBe(false);
    expect(isRetryableJevError(new JevError("x", { status: 200, errorType: "provider_overloaded" }))).toBe(true);
    expect(isRetryableJevError(new JevError("x", { status: 400, errorType: "rate_limit_exceeded" }))).toBe(false);
    expect(isRetryableJevError(new TypeError("fetch failed"))).toBe(false);
  });
  it("retries a 429 once, honouring Retry-After, and returns the second answer", async () => {
    const replies = [err(429, { error: { code: 429 } }, { "retry-after": "1" }), jevReply({ m0: 0.6 })];
    const fetchMock = vi.fn(async () => replies.shift()!);
    const waits: number[] = [];
    const out = await askSystemOne(gate, "s", q, { fetch: fetchMock as typeof fetch, sleep: async (ms) => void waits.push(ms) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([1000]);
    expect([out.requests, out.retries, out.failedGroups]).toEqual([2, 1, 0]);
    expect(readNouls(out.answers, ["m0"])).toEqual([0.6]);
  });
  it("never retries a 400, and the error carries status and error_type", async () => {
    const fetchMock = vi.fn(async () => err(400, { error: { code: 400, message: JSON.stringify({ error_type: "invalid_request" }) } }));
    const thrown = await askSystemOne(gate, "s", q, { fetch: fetchMock as typeof fetch, sleep: async () => {} }).catch((e) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(JevError);
    expect([thrown.status, thrown.errorType, thrown.message]).toEqual([400, "invalid_request", "Jev HTTP 400 (invalid_request)"]);
  });
  it("retries a 200 carrying a transient error_type", async () => {
    const replies = [new Response(JSON.stringify({ error: { message: JSON.stringify({ error_type: "provider_overloaded" }) } })), jevReply({ m0: 0.3 })];
    const fetchMock = vi.fn(async () => replies.shift()!);
    const out = await askSystemOne(gate, "s", q, { fetch: fetchMock as typeof fetch, sleep: async () => {} });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.retries).toBe(1);
  });
  it("does not retry when the wait would leave under 1 s of the budget", async () => {
    const fetchMock = vi.fn(async () => err(503, "down", { "retry-after": "3.5" }));
    const thrown = await askSystemOne(gate, "s", q, { fetch: fetchMock as typeof fetch, sleep: async () => {} }).catch((e) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(thrown.status).toBe(503);
  });
  it("marks a failed retry as retried and throws it", async () => {
    const fetchMock = vi.fn(async () => err(502, "x"));
    const thrown = await askSystemOne(gate, "s", q, { fetch: fetchMock as typeof fetch, sleep: async () => {} }).catch((e) => e);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([thrown.status, thrown.retried]).toEqual([502, true]);
  });
  it("keeps the split groups that answered and leaves the failed group's questions unanswered", async () => {
    const memories = Array.from({ length: 10 }, (_, i) => `memory ${i} ` + "x".repeat(3900));
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const keys = Object.keys(JSON.parse(String(init.body)).questions);
      return keys.includes("m0") ? err(400, "bad") : jevReply(Object.fromEntries(keys.map((k) => [k, 0.8])));
    });
    const judged = await judgeMemories(gate, "t", memories, { fetch: fetchMock as typeof fetch });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(judged.nouls[0]).toBeNull();
    expect(judged.nouls.at(-1)).toBe(0.8);
    expect(judged.failedGroups).toBe(1);
    expect(judged.unanswered).toBe(judged.nouls.filter((n) => n === null).length);
    expect(judged.errors).toEqual([{ status: 400, errorType: null }]);
  });
  it("charges every phase to one turn budget and refuses a phase when it is spent", async () => {
    const budget = new JevTurnBudget(4000);
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return jevReply({ m0: 0.5 });
    });
    await askSystemOne(gate, "s", q, { fetch: slow as typeof fetch, budget });
    expect(budget.remainingMs()).toBeLessThanOrEqual(3945);
    budget.spend(10_000);
    await expect(askSystemOne(gate, "s", q, { fetch: slow as typeof fetch, budget })).rejects.toThrow("budget spent");
    expect(slow).toHaveBeenCalledTimes(1);
  });
  it("bounds a phase by what is left of the budget", async () => {
    const budget = new JevTurnBudget(300);
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
    );
    const t0 = Date.now();
    await expect(askSystemOne(gate, "s", q, { fetch: hang as unknown as typeof fetch, budget })).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(budget.remainingMs()).toBeLessThan(100);
  });
});

describe("request building and selection", () => {
  it("puts each memory in its own Noul with the fixed task", () => {
    const q = buildJevRecallQuestions(["a", "b"]);
    expect(Object.keys(q)).toEqual(["m0", "m1"]);
    expect(q.m1).toEqual({ type: "noul", instructions: { task: JEV_RECALL_QUESTION, memory: "b" } });
  });
  it("splits requests under the byte limit and loses no question", () => {
    const q = buildJevRecallQuestions(Array.from({ length: 12 }, () => "x".repeat(3000)));
    const groups = splitJevRequests("m", "state", q, 10_000);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flatMap((g) => Object.keys(g)).sort()).toEqual(Object.keys(q).sort());
    for (const g of groups) expect(Buffer.byteLength(JSON.stringify({ model: "m", state: "state", questions: g }))).toBeLessThan(10_000);
  });
  it("selects at or above the threshold, best first, capped; may select none", () => {
    expect(selectByNoul([0.9, 0.2, 0.7, null, 0.7], 0.5, 5)).toEqual([0, 2, 4]);
    expect(selectByNoul([0.9, 0.2, 0.7], 0.5, 1)).toEqual([0]);
    expect(selectByNoul([0.1, 0.2], 0.5, 5)).toEqual([]);
    const texts = ["gateway-watchdog.cmd wraps gateway.cmd in a restart loop and logs crashes", "The watchdog gateway-watchdog.cmd wraps gateway.cmd in an infinite restart loop, logging crashes", "Nothing supervises the gateway process today"];
    expect(selectByNoul([0.77, 0.71, 0.6], 0.5, 5, texts)).toEqual([0, 2]);
  });
});

describe("selectDistinct", () => {
  const gate = resolveJevRecallGate({ apiKey: KEY, maxMemories: 2 }, {});
  const mem = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
    id,
    text,
    shown: `Stored 2 days ago: ${text}`,
    day: "2026-12-20",
    type: "observation",
    ...extra,
  });
  const texts = [mem("a", "watchdog A"), mem("b", "watchdog A again"), mem("c", "other fact"), mem("d", "third fact")];
  it("skips a memory Jev says adds nothing to a better one, and fills the cap with the next", async () => {
    const bodies: Array<{ questions: Record<string, { instructions: Record<string, string> }> }> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const keys = Object.keys(body.questions);
      return jevReply(Object.fromEntries(keys.map((k) => [k, k === "r0_1" ? 0.9 : 0.1])));
    });
    const out = await selectDistinct(gate, "state", [0.9, 0.8, 0.7, 0.6], texts, { fetch: fetchMock as typeof fetch });
    expect(out.picked).toEqual([0, 2]);
    expect(out.repeats).toEqual([{ index: 1, of: 0 }]);
    expect(out.drops).toEqual([null, "repeat:a", null, "cap"]);
    expect(out.asked).toBe(6);
    const q = bodies[0].questions.r0_1.instructions;
    expect(q.task).toBe("Memory B adds no information that Memory A does not already say.");
    expect(REPEAT_INSTRUCTIONS).toBe(q.task);
    expect(q.memory_a).toBe("Stored 2 days ago: watchdog A");
  });
  it("falls back to the word-overlap selection when Jev fails, and says why", async () => {
    const out = await selectDistinct(gate, "state", [0.9, 0.8, 0.7], texts, {
      fetch: (async () => new Response("x", { status: 400 })) as typeof fetch,
    });
    expect(out.picked).toEqual([0, 2]);
    expect(out.fallbackReason).toBe("Jev HTTP 400");
    expect(out.status).toBe(400);
  });
  it("never asks or drops a pair whose stored day or fact type differ", async () => {
    const pool = [
      mem("a", "gateway watchdog restarts the gateway"),
      mem("b", "gateway watchdog restarts the gateway again", { day: "2026-12-21" }),
      mem("c", "gateway watchdog restarts the gateway, as a world fact", { type: "world" }),
    ];
    const asked: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const keys = Object.keys(JSON.parse(String(init.body)).questions);
      asked.push(...keys);
      return jevReply(Object.fromEntries(keys.map((k) => [k, 0.99])));
    });
    const wide = resolveJevRecallGate({ apiKey: KEY, maxMemories: 5 }, {});
    const out = await selectDistinct(wide, "state", [0.9, 0.8, 0.7], pool, { fetch: fetchMock as typeof fetch });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect([out.asked, out.guarded]).toEqual([0, 3]);
    expect(out.picked).toEqual([0, 1, 2]);
    // The word-overlap fallback keeps the same guards.
    const failed = await selectDistinct(wide, "state", [0.9, 0.8, 0.7, 0.6], [...pool, mem("d", "gateway watchdog restarts the gateway again!")], {
      fetch: (async () => new Response("x", { status: 500 })) as typeof fetch,
      sleep: async () => {},
    });
    expect(failed.picked).toEqual([0, 1, 2]);
    expect(failed.drops[3]).toBe("repeat:a");
  });
  it("drops exact text duplicates in code, without asking, and labels every other drop", async () => {
    const pool = [mem("a", "same  fact"), mem("b", "same fact"), mem("c", "low"), mem("d", "silent"), mem("e", "other")];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const keys = Object.keys(JSON.parse(String(init.body)).questions);
      return jevReply(Object.fromEntries(keys.map((k) => [k, 0.1])));
    });
    const out = await selectDistinct(gate, "state", [0.9, 0.85, 0.2, null, 0.6], pool, { fetch: fetchMock as typeof fetch });
    expect(out.picked).toEqual([0, 4]);
    expect(out.drops).toEqual([null, "duplicate-text", "below", "unanswered", null]);
    expect(out.duplicates).toBe(1);
    expect(Object.keys(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).questions)).toEqual(["r0_4"]);
  });
});

describe("state and memory ages", () => {
  const user = (text: string) => ({ role: "user" as const, text });
  const assistant = (text: string) => ({ role: "assistant" as const, text });
  it("keeps the last 2 exchanges, newest kept, without the current message", () => {
    const got = recentConversation(
      [user("first question"), assistant("first answer"), user("second"), assistant("second answer"), user("third"), assistant("third answer"), user("go ahead")],
      "go ahead"
    );
    expect(got.text).toBe("user: second\nassistant: second answer\nuser: third\nassistant: third answer");
    expect(got.truncated).toBe(false);
  });
  it("cuts from the oldest end; the message the cut lands in keeps its tail", () => {
    const longAnswer = "A".repeat(2000) + " the plan ends with the restart step";
    const got = recentConversation([user("old question " + "q".repeat(1500)), assistant(longAnswer), user("ok, go ahead")], "ok, go ahead", {
      maxChars: 1000,
    });
    expect(got.truncated).toBe(true);
    expect(got.text.startsWith("assistant: ...")).toBe(true);
    expect(got.text.endsWith("the plan ends with the restart step")).toBe(true);
    expect(got.text).not.toContain("old question");
    expect(got.text.length).toBeLessThanOrEqual(1000);
  });
  it("puts today's date once, the task, the reasoning tail on a reasoning recall, then the conversation", () => {
    const state = buildJevRecallState({
      task: "fix it",
      recent: { text: "user: earlier", truncated: false },
      reasoning: "R".repeat(2000) + " check the probe",
      now: new Date("2026-12-22T23:30:00Z"),
    });
    expect(state.text.match(/2026-12-22/g)).toHaveLength(1);
    expect(state.text).toContain("Today's date: 2026-12-22\n\nCurrent task:\nfix it\n\nCurrent step (assistant reasoning):\n...");
    expect(state.text).toContain("check the probe\n\nRecent conversation:\nuser: earlier");
    expect(state.truncated).toBe(true);
    expect(state.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(state.length).toBe(state.text.length);
    expect(buildJevRecallState({ task: "t", now: new Date(0) }).text).not.toContain("assistant reasoning");
  });
  it("computes a relative age from occurred_start, else mentioned_at, by UTC calendar day", () => {
    const now = new Date("2026-12-22T01:00:00Z");
    expect(memoryAgeDays({ occurred_start: "2026-12-19T23:59:00Z", mentioned_at: "2026-12-01T00:00:00Z" }, now)).toBe(3);
    expect(memoryAgeDays({ mentioned_at: "2026-12-21T23:00:00Z" }, now)).toBe(1);
    expect(memoryAgeDays({ mentioned_at: "2026-12-22T00:10:00Z" }, now)).toBe(0);
    expect(memoryAgeDays({ mentioned_at: "2026-12-25T00:00:00Z" }, now)).toBe(0);
    expect(memoryAgeDays({ mentioned_at: "not a date" }, now)).toBeNull();
    expect(memoryAgeDays({}, now)).toBeNull();
    expect([memoryAgePrefix(0), memoryAgePrefix(1), memoryAgePrefix(3), memoryAgePrefix(null)]).toEqual([
      "Stored today: ",
      "Stored 1 day ago: ",
      "Stored 3 days ago: ",
      "",
    ]);
    expect(memoryForJev("fact", 3)).toBe("Stored 3 days ago: fact");
  });
});

describe("judgeMemories", () => {
  const gate = resolveJevRecallGate({ apiKey: KEY }, {});
  it("posts to /v1/systemone with the state and reads nouls by key", async () => {
    const fetchMock = vi.fn(async () => jevReply({ m0: 0.8, m1: 0.1 }));
    const judged = await judgeMemories(gate, "Current task:\nfix the gateway", ["one", "two"], { fetch: fetchMock as typeof fetch });
    expect(judged.nouls).toEqual([0.8, 0.1]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/systemone");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("typesafe/jev-1.13");
    expect(body.state).toContain("Current task:\nfix the gateway");
    expect(body.questions.m0.instructions.memory).toBe("one");
  });
  it("throws on an HTTP error and on a 200 that carries an error", async () => {
    await expect(judgeMemories(gate, "t", ["a"], { fetch: (async () => new Response("x", { status: 502 })) as typeof fetch, sleep: async () => {} })).rejects.toThrow("Jev HTTP 502");
    await expect(
      judgeMemories(gate, "t", ["a"], { fetch: (async () => jevReply({}, { error: { code: 500 } })) as typeof fetch })
    ).rejects.toThrow("no answers");
  });
});

describe("recall hook with the gate", () => {
  let service: ServiceConfig;
  let hooks: Map<string, Parameters<MoltbotPluginAPI["on"]>[1]>;
  let directory: string;
  let jevAnswer: (body: { state: string; questions: Record<string, { instructions: Record<string, string> }> }) => Response;
  const jevBodies: Array<{ model: string; state: string; questions: Record<string, { instructions: Record<string, string> }> }> = [];
  const ctx: PluginHookAgentContext = {
    agentId: "main",
    sessionKey: "agent:main:telegram:group:-1:topic:9",
    messageProvider: "telegram",
    channelId: "test",
    senderId: "test",
  };
  const pool = {
    results: [
      { id: "m-a", text: "Alpha memory about the gateway fix", type: "observation" as const },
      { id: "m-b", text: "Bravo memory, unrelated", type: "observation" as const },
      { id: "m-c", text: "Charlie memory with the liveness checks", type: "observation" as const },
      { id: "m-d", text: "Delta memory, unrelated", type: "observation" as const },
    ],
  };
  const logFile = () => join(directory, "jev.jsonl");

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hindsight-jev-gate-"));
    hooks = new Map();
    jevAnswer = () => jevReply({ m0: 0.9, m1: 0.2, m2: 0.7, m3: 0.1 });
    jevBodies.length = 0;
    clearWisdomCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!String(url).endsWith("/v1/systemone"))
          return new Response(JSON.stringify({ api_version: "0.10.0", features: { store_document_text: true } }), {
            headers: { "Content-Type": "application/json" },
          });
        const body = JSON.parse(String(init?.body));
        jevBodies.push(body);
        return jevAnswer(body);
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
                recallTopK: 2,
                retainQueuePath: join(directory, "queue.jsonl"),
                logLevel: "error",
                recallTrigger: "every-build",
                jevRecallGate: { apiKey: KEY, logPath: logFile(), chooseQuery: false, shadowModel: "" },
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
    await service.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });
  const MSG = "How did we fix the gateway liveness?";
  const run = (messages: unknown[] = []) => hooks.get("before_prompt_build")!({ rawMessage: MSG, messages }, ctx);
  const say = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  // Answers select questions by key and repeat questions with `repeat`.
  const answerBy = (select: Record<string, number>, repeat = 0.1) => (body: { questions: Record<string, unknown> }) =>
    jevReply(Object.fromEntries(Object.keys(body.questions).map((k) => [k, k.startsWith("r") ? repeat : (select[k] ?? 0.1)])));
  const logged = () => readFileSync(logFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  it("asks for the wider pool and injects only the memories Jev keeps, best first", async () => {
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const out = (await run()) as { prependContext: string };
    expect((recall.mock.calls[0][2] as { maxTokens?: number }).maxTokens).toBe(4096);
    expect(out.prependContext).toContain("Alpha memory");
    expect(out.prependContext).toContain("Charlie memory");
    expect(out.prependContext).not.toContain("Bravo memory");
    expect(out.prependContext.indexOf("Alpha")).toBeLessThan(out.prependContext.indexOf("Charlie"));
    const [decision] = logged();
    expect(decision.outcome).toBe("selected");
    expect(decision.candidates.map((c: { id: string; selected: boolean }) => [c.id, c.selected])).toEqual([
      ["m-a", true],
      ["m-b", false],
      ["m-c", true],
      ["m-d", false],
    ]);
  });

  it("judges a wisdom candidate with the server pool and can inject it", async () => {
    clearWisdomCache();
    jevAnswer = () => jevReply({ m0: 0.1, m1: 0.1, m2: 0.1, m3: 0.1, m4: 0.95 });
    vi.spyOn(HindsightClient.prototype, "recall").mockImplementation((async (_bank: string, _q: string, opts?: { tags?: string[] }) =>
      opts?.tags?.includes("type:derived_principles")
        ? { results: [{ id: "w-1", text: "Echo principle: verify before claiming done", type: "observation", tags: ["type:derived_principles"] }] }
        : pool) as never);
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Echo principle");
    expect(out.prependContext).not.toContain("Alpha memory");
    const decision = logged().find((d: { kind: string }) => d.kind === "select");
    expect(decision.candidates.at(-1)).toEqual(expect.objectContaining({ id: "w-1", selected: true, origin: "wisdom", serverRank: 0 }));
  });

  it("injects nothing when Jev keeps no memory", async () => {
    jevAnswer = () => jevReply({ m0: 0.1, m1: 0.2, m2: 0.3, m3: 0.1 });
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    expect(await run()).toBeUndefined();
    expect(logged()[0].outcome).toBe("none");
  });

  it("falls back to the server's top recallTopK when Jev fails", async () => {
    jevAnswer = () => new Response("down", { status: 503 });
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Alpha memory");
    expect(out.prependContext).toContain("Bravo memory");
    expect(out.prependContext).not.toContain("Charlie memory");
    const [decision] = logged();
    expect(decision.outcome).toBe("fallback");
    expect(decision.reason).toContain("503");
  });

  it("sends one state: today's date once, the newest 2 exchanges kept, the current message once", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    await run([
      say("user", "very old question about printers"),
      say("assistant", "old answer"),
      say("user", "second question"),
      say("assistant", "second answer"),
      say("user", "third question"),
      say("assistant", "B".repeat(4000) + " newest tail of the plan"),
      say("user", MSG),
    ]);
    const state = jevBodies[0].state;
    expect(state.match(new RegExp(new Date().toISOString().slice(0, 10), "g"))).toHaveLength(1);
    expect(state.startsWith("Today's date: ")).toBe(true);
    expect(state).toContain("newest tail of the plan");
    expect(state).not.toContain("very old question");
    expect(state).not.toContain("second answer");
    expect(state.split(MSG)).toHaveLength(2);
    expect(state.length).toBeLessThan(3_300);
    // Query choice and gate share it; the repeat check gets the task-free REPEAT_STATE.
    expect(new Set(jevBodies.filter((b) => b.state !== REPEAT_STATE).map((b) => b.state)).size).toBe(1);
    for (const b of jevBodies) if (JSON.stringify(b.questions).includes("memory_a")) expect(b.state).toBe(REPEAT_STATE);
    const [select] = logged();
    expect(select.state).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{16}$/), length: state.length, truncated: true });
  });

  it("shows each memory with a code-computed age, never a raw date", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m-a", text: "Alpha memory", type: "observation", mentioned_at: daysAgo(3) },
        { id: "m-b", text: "Bravo memory", type: "observation", occurred_start: daysAgo(1), mentioned_at: daysAgo(9) },
        { id: "m-c", text: "Charlie memory", type: "observation" },
      ],
    } as never);
    await run();
    const qs = jevBodies[0].questions;
    expect([qs.m0.instructions.memory, qs.m1.instructions.memory, qs.m2.instructions.memory]).toEqual([
      "Stored 3 days ago: Alpha memory",
      "Stored 1 day ago: Bravo memory",
      "Charlie memory",
    ]);
    expect(logged()[0].candidates.map((c: { ageDays: number | null }) => c.ageDays)).toEqual([3, 1, null]);
  });

  it("logs select and repeat lines with one turn id, hashes, ranks, origins, drop reasons and the counterfactual", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    await run();
    const [select, repeat] = logged();
    expect([select.kind, repeat.kind]).toEqual(["select", "repeat"]);
    expect(select.turnId).toMatch(/^[0-9a-f]{16}$/);
    expect(repeat.turnId).toBe(select.turnId);
    expect(select.counterfactual).toEqual(["m-a", "m-b"]);
    expect(select.versions).toEqual({
      questionHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      maxMemories: 5,
      maxCandidates: 30,
      poolMaxTokens: 4096,
      model: "typesafe/jev-1.13",
    });
    expect(select.unanswered).toBe(0);
    expect(select.candidates[0]).toEqual({
      id: "m-a",
      textHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      ageDays: null,
      serverRank: 0,
      origin: "message",
      noul: 0.9,
      selected: true,
      dropReason: null,
    });
    expect(select.candidates.map((c: { dropReason: string | null }) => c.dropReason)).toEqual([null, "below", null, "below"]);
    expect(repeat).toEqual(expect.objectContaining({ outcome: "asked", pairs: 1, guarded: 0, repeats: [] }));
    expect(repeat.versions.questionHash).not.toBe(select.versions.questionHash);
    expect(typeof repeat.elapsedMs).toBe("number");
  });

  it("drops exact duplicates in code and never asks pairs of different days or fact types", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({
      results: [
        { id: "m-a", text: "The gateway restarts via the watchdog", type: "observation", mentioned_at: daysAgo(2) },
        { id: "m-b", text: "The gateway restarts via the watchdog", type: "observation", mentioned_at: daysAgo(2) },
        { id: "m-c", text: "The gateway restarts via the watchdog loop", type: "observation", mentioned_at: daysAgo(5) },
        { id: "m-d", text: "The gateway restarts via the watchdog script", type: "world", mentioned_at: daysAgo(2) },
      ],
    } as never);
    jevAnswer = answerBy({ m0: 0.9, m1: 0.85, m2: 0.8, m3: 0.75 }, 0.99);
    const out = (await run()) as { prependContext: string };
    // Only the select request: no pair qualified for the repeat question.
    expect(jevBodies).toHaveLength(1);
    expect(out.prependContext).toContain("watchdog loop");
    expect(out.prependContext).toContain("watchdog script");
    const [select, repeat] = logged();
    expect(select.candidates.map((c: { dropReason: string | null }) => c.dropReason)).toEqual([null, "duplicate-text", null, null]);
    expect(repeat).toEqual(expect.objectContaining({ outcome: "not-asked", pairs: 0, guarded: 3, duplicates: 1 }));
  });

  it("drops a repeat Jev confirms and logs which memory it repeats", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    jevAnswer = answerBy({ m0: 0.9, m2: 0.7 }, 0.95);
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).not.toContain("Charlie memory");
    const [select, repeat] = logged();
    expect(select.candidates[2].dropReason).toBe("repeat:m-a");
    expect(repeat.repeats).toEqual([{ id: "m-c", of: "m-a" }]);
    expect(jevBodies[1].questions.r0_2.instructions.task).toBe("Memory B adds no information that Memory A does not already say.");
  });

  it("retries a 429 once and injects the answer; never retries a 400", async () => {
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    let calls = 0;
    jevAnswer = (body) => {
      calls++;
      return calls === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } }) : answerBy({ m0: 0.9, m2: 0.7 })(body);
    };
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Charlie memory");
    const [select] = logged();
    expect([select.outcome, select.requests, select.retries]).toEqual(["selected", 2, 1]);

    rmSync(logFile(), { force: true });
    calls = 0;
    jevAnswer = () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: 400, message: JSON.stringify({ error_type: "invalid_request" }) } }), { status: 400 });
    };
    const fallback = (await run()) as { prependContext: string };
    expect(calls).toBe(1);
    expect(fallback.prependContext).toContain("Bravo memory");
    const [failed] = logged();
    expect([failed.outcome, failed.status, failed.errorType]).toEqual(["fallback", 400, "invalid_request"]);
    expect(failed.reason).toBe("Jev HTTP 400 (invalid_request)");
  });

  it("keeps the answers of split groups that succeeded and marks the rest unanswered", async () => {
    const big = Array.from({ length: 10 }, (_, i) => ({ id: `big-${i}`, text: `Memory ${i} ` + "x".repeat(3900), type: "observation" }));
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue({ results: big } as never);
    jevAnswer = (body) =>
      "m0" in body.questions ? new Response("bad", { status: 400 }) : answerBy(Object.fromEntries(big.map((_, i) => [`m${i}`, 0.8])))(body);
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Memory 9 ");
    expect(out.prependContext).not.toContain("Memory 0 ");
    const [select] = logged();
    expect(select.outcome).toBe("selected");
    expect(select.failedGroups).toBe(1);
    expect(select.status).toBe(400);
    expect(select.candidates[0]).toEqual(expect.objectContaining({ noul: null, dropReason: "unanswered" }));
    expect(select.unanswered).toBe(select.candidates.filter((c: { noul: number | null }) => c.noul === null).length);
  });

  const restartWith = async (gateConfig: Record<string, unknown>) => {
    await service.stop();
    hooks = new Map();
    plugin({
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
                recallTopK: 2,
                retainQueuePath: join(directory, "queue3.jsonl"),
                logLevel: "error",
                recallTrigger: "every-build",
                jevRecallGate: { apiKey: KEY, logPath: logFile(), chooseQuery: false, ...gateConfig },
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
    } as MoltbotPluginAPI);
    await service.start();
  };

  it("asks the shadow model in parallel, never waits for it, never lets it change the injection", async () => {
    await restartWith({});
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    let release!: () => void;
    const shadowGate = new Promise<void>((r) => (release = r));
    jevAnswer = (body) => {
      if ((body as unknown as { model: string }).model === "typesafe/jev-1.16-20261216") {
        // Held until the test releases it: the turn must finish first.
        return shadowGate.then(() =>
          jevReply({ m0: 0.01, m1: 0.99, m2: 0.01, m3: 0.99 }, { model: "typesafe/jev-1.16-20261216" })
        ) as unknown as Response;
      }
      return answerBy({ m0: 0.9, m2: 0.7 })(body);
    };
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Alpha memory");
    expect(out.prependContext).toContain("Charlie memory");
    expect(out.prependContext).not.toContain("Bravo memory");
    expect(logged().map((d) => d.kind)).toEqual(["select", "repeat"]);
    expect(jevBodies.filter((b) => b.model === "typesafe/jev-1.16-20261216")).toHaveLength(1);
    const shadowBody = jevBodies.find((b) => b.model === "typesafe/jev-1.16-20261216")!;
    const mainBody = jevBodies.find((b) => b.model === "typesafe/jev-1.13")!;
    expect(shadowBody.state).toBe(mainBody.state);
    expect(shadowBody.questions).toEqual(mainBody.questions);
    release();
    await vi.waitFor(() => expect(logged().map((d) => d.kind)).toContain("shadow"));
    const [select, , shadow] = logged();
    expect(shadow.turnId).toBe(select.turnId);
    expect(shadow.outcome).toBe("answered");
    expect(shadow.model).toBe("typesafe/jev-1.16-20261216");
    expect(shadow.versions.model).toBe("typesafe/jev-1.16-20261216");
    expect(shadow.candidates).toEqual([
      { id: "m-a", noul: 0.01 },
      { id: "m-b", noul: 0.99 },
      { id: "m-c", noul: 0.01 },
      { id: "m-d", noul: 0.99 },
    ]);
  });

  it("logs a failed shadow without touching the turn", async () => {
    await restartWith({ shadowModel: "typesafe/jev-shadow-test" });
    vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    jevAnswer = (body) =>
      (body as unknown as { model: string }).model === "typesafe/jev-shadow-test"
        ? new Response("no such model", { status: 404 })
        : answerBy({ m0: 0.9, m2: 0.7 })(body);
    const out = (await run()) as { prependContext: string };
    expect(out.prependContext).toContain("Charlie memory");
    await vi.waitFor(() => expect(logged().map((d) => d.kind)).toContain("shadow"));
    const shadow = logged().find((d) => d.kind === "shadow");
    expect([shadow.outcome, shadow.status, shadow.reason]).toEqual(["fallback", 404, "Jev HTTP 404"]);
  });

  it("keeps the old path when the gate is disabled", async () => {
    await service.stop();
    hooks = new Map();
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
                recallTopK: 2,
                retainQueuePath: join(directory, "queue2.jsonl"),
                logLevel: "error",
                recallTrigger: "every-build",
                jevRecallGate: { enabled: false, apiKey: KEY, logPath: logFile() },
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
    const recall = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    const out = (await run()) as { prependContext: string };
    expect((recall.mock.calls[0][2] as { maxTokens?: number }).maxTokens).toBe(1024);
    expect(out.prependContext).toContain("Bravo memory");
    expect(existsSync(logFile())).toBe(false);
  });
});
