import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./index.js";
import {
  JEV_RECALL_QUESTION,
  JevError,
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
    const judged = await judgeMemories(gate, "t", null, memories, { fetch: fetchMock as typeof fetch });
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
  const texts = ["watchdog A", "watchdog A again", "other fact", "third fact"];
  it("skips a memory Jev calls a repeat of a better one, and fills the cap with the next", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const keys = Object.keys(JSON.parse(String(init.body)).questions);
      return jevReply(Object.fromEntries(keys.map((k) => [k, k === "r0_1" ? 0.9 : 0.1])));
    });
    const out = await selectDistinct(gate, "state", [0.9, 0.8, 0.7, 0.6], texts, { fetch: fetchMock as typeof fetch });
    expect(out.picked).toEqual([0, 2]);
    expect(out.repeats).toEqual([1]);
  });
  it("falls back to the word-overlap selection when Jev fails", async () => {
    const out = await selectDistinct(gate, "state", [0.9, 0.8, 0.7], texts, {
      fetch: (async () => new Response("x", { status: 500 })) as typeof fetch,
    });
    expect(out.picked).toEqual([0, 2]);
  });
});

describe("judgeMemories", () => {
  const gate = resolveJevRecallGate({ apiKey: KEY }, {});
  it("posts to /v1/systemone with the state and reads nouls by key", async () => {
    const fetchMock = vi.fn(async () => jevReply({ m0: 0.8, m1: 0.1 }));
    const judged = await judgeMemories(gate, "fix the gateway", "Prior context: ...", ["one", "two"], { fetch: fetchMock as typeof fetch });
    expect(judged.nouls).toEqual([0.8, 0.1]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/systemone");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("typesafe/jev-1.13");
    expect(body.state).toContain("Current task:\nfix the gateway");
    expect(body.questions.m0.instructions.memory).toBe("one");
  });
  it("throws on an HTTP error and on a 200 that carries an error", async () => {
    await expect(judgeMemories(gate, "t", null, ["a"], { fetch: (async () => new Response("x", { status: 502 })) as typeof fetch })).rejects.toThrow("Jev HTTP 502");
    await expect(
      judgeMemories(gate, "t", null, ["a"], { fetch: (async () => jevReply({}, { error: { code: 500 } })) as typeof fetch })
    ).rejects.toThrow("no answers");
  });
});

describe("recall hook with the gate", () => {
  let service: ServiceConfig;
  let hooks: Map<string, Parameters<MoltbotPluginAPI["on"]>[1]>;
  let directory: string;
  let jevAnswer: () => Response;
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        String(url).endsWith("/v1/systemone")
          ? jevAnswer()
          : new Response(JSON.stringify({ api_version: "0.10.0", features: { store_document_text: true } }), {
              headers: { "Content-Type": "application/json" },
            })
      )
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
                jevRecallGate: { apiKey: KEY, logPath: logFile(), chooseQuery: false },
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
  const run = () => hooks.get("before_prompt_build")!({ rawMessage: "How did we fix the gateway liveness?", messages: [] }, ctx);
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
    expect(decision.candidates.at(-1)).toEqual(expect.objectContaining({ id: "w-1", selected: true, source: "wisdom" }));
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
