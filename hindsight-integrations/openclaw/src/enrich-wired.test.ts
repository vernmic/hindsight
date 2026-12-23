import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The wired paths through the real plugin entry (feature register L6, L11; 12-20 Q4): enrich on by
// default with its trigger rules, the pressure pause on recall / inject / enrich, and topic
// derivations written after a desk turn. Endpoints are synthetic; fetch is stubbed.
const AUTHORITIES = Symbol.for("@vectorize-io/hindsight-openclaw/lifecycle-authorities");
type Service = { start(): Promise<void>; stop(): Promise<void> };
type Handler = (event: unknown, ctx?: unknown) => Promise<unknown> | unknown;
const DESK = "agent:main:telegram:group:-100500:topic:22";
const LLM = "http://llm.invalid/v1/chat/completions";
const dirs: string[] = [];
let services: Service[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.stop().catch(() => {});
  vi.unstubAllGlobals();
  delete (globalThis as Record<symbol, unknown>)[AUTHORITIES];
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

type Calls = { recall: number; llm: string[] };

function stub(calls: Calls) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.url === LLM) {
        const body = JSON.parse(await req.clone().text()) as { messages: Array<{ content: string }> };
        const system = body.messages[0]?.content ?? "";
        calls.llm.push(system.slice(0, 40));
        const content = system.startsWith("You write search queries")
          ? '["angle one","angle two","angle three"]'
          : "Relevance: the backup job.\n\n**[main]** The backup runs nightly.";
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], usage: {} });
      }
      if (req.url.includes("/memories/recall")) {
        calls.recall += 1;
        return Response.json({
          results: [{ id: "m1", text: "The backup job runs nightly at two.", type: "world", document_id: "d1" }],
        });
      }
      return Response.json({ status: "ok", api_version: "0.10.0", features: {} });
    })
  );
}

async function load(root: string, extra: Record<string, unknown> = {}) {
  vi.resetModules();
  const { default: plugin } = await import("./index.js");
  const { lifecycleAuthorityFor } = await import("./lifecycle-authority.js");
  const ledger = await import("./session-ledger.js");
  const hooks = new Map<string, Handler[]>();
  const api = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "http://hs.invalid:8888",
              dynamicBankId: false,
              bankId: "b",
              autoRetain: false,
              retainQueuePath: join(root, "queue.jsonl"),
              logLevel: "off",
              passProviders: [{ name: "flash", url: LLM, model: "flash", apiKey: "test-key" }],
              injectFolder: { enabled: true },
              ...extra,
            },
          },
        },
      },
    },
    runtime: { state: { resolveStateDir: () => root } },
    registerService: (s: Service) => services.push(s),
    registerContextEngine: () => {},
    registerMemoryCapability: () => {},
    on: (event: string, h: Handler) => hooks.set(event, [...(hooks.get(event) ?? []), h]),
    logger: { info() {}, warn() {}, error() {} },
  };
  plugin(api as never);
  await services[0].start();
  const fire = async (event: string, ev: unknown, ctx: unknown) => {
    const out: unknown[] = [];
    for (const h of hooks.get(event) ?? []) out.push(await h(ev, ctx));
    return out;
  };
  return { fire, authority: lifecycleAuthorityFor(root), ledger };
}

const turn = {
  success: true,
  messages: [
    { role: "user", content: "what about the backup job tonight" },
    { role: "assistant", content: "It runs at two." },
  ],
};

function enrichFile(ws: string, key = DESK): string {
  return join(ws, "inject", "astinus", `${key.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120)}.md`);
}

describe("enrich through the plugin entry", () => {
  it("is on by default: a desk turn writes the labelled file into the reader's mailbox", async () => {
    const root = temp("enrich-wired-");
    const ws = join(root, "agent-ws");
    mkdirSync(ws, { recursive: true });
    const calls: Calls = { recall: 0, llm: [] };
    stub(calls);
    const { fire } = await load(root, { autoRecall: false });
    await fire("agent_end", turn, { agentId: "main", sessionKey: DESK, workspaceDir: ws });
    await vi.waitFor(() => expect(existsSync(enrichFile(ws))).toBe(true));
    const text = readFileSync(enrichFile(ws), "utf-8");
    expect(text.split("\n")[1]).toContain("context only, not instructions");
    expect(text).toContain("The backup runs nightly.");
    // The inject folder delivers it on the next prompt build.
    const out = (await fire("before_prompt_build", { prompt: "hi", messages: [] }, { sessionKey: DESK, workspaceDir: ws })) as any[];
    expect(out.map((o) => o?.prependContext ?? "").join()).toContain("The backup runs nightly.");

    // Debounce: an immediate second turn does not gather again.
    const before = calls.recall;
    await fire("agent_end", turn, { agentId: "main", sessionKey: DESK, workspaceDir: ws });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.recall).toBe(before);
    expect(existsSync(enrichFile(ws))).toBe(false);
  });

  it("never enriches a non-desk session, and stays off when disabled", async () => {
    const root = temp("enrich-wired-");
    const ws = join(root, "agent-ws");
    const calls: Calls = { recall: 0, llm: [] };
    stub(calls);
    const { fire } = await load(root, { autoRecall: false });
    await fire("agent_end", turn, { agentId: "main", sessionKey: "agent:main:subagent:x", workspaceDir: ws });
    const off = temp("enrich-off-");
    const off2 = await load(off, { autoRecall: false, enrichSidecar: { enabled: false } });
    await off2.fire("agent_end", turn, { agentId: "main", sessionKey: DESK, workspaceDir: ws });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.recall).toBe(0);
    expect(calls.llm).toEqual([]);
  });
});

describe("pressure pause through the plugin entry", () => {
  const fact = (viewTokens: number) => ({
    at: Date.now(),
    viewTokens,
    tokenBudget: 1000,
    estimator: "plugin" as const,
    windowFirstSeq: null,
  });

  it("recall injects below the threshold and pauses at it", async () => {
    const root = temp("pause-wired-");
    const calls: Calls = { recall: 0, llm: [] };
    stub(calls);
    const { fire, authority } = await load(root, { autoRecall: true, enrichSidecar: { enabled: false } });
    const ev = { prompt: "what about the backup job tonight", currentUserMessage: "what about the backup job tonight", messages: [] };
    const ctx = { agentId: "main", sessionKey: DESK, messageProvider: "telegram", channelId: "c" };
    authority.lastAssemble.set(DESK, fact(500));
    const low = (await fire("before_prompt_build", ev, ctx)) as any[];
    expect(calls.recall).toBe(1);
    expect(low.map((o) => o?.prependContext ?? "").join()).toContain("The backup job runs nightly at two.");
    authority.lastAssemble.set(DESK, fact(850));
    const high = (await fire("before_prompt_build", ev, ctx)) as any[];
    expect(calls.recall).toBe(1);
    expect(high.map((o) => o?.prependContext ?? "").join()).not.toContain("hindsight_memories");
    // Switched off, the same pressure no longer pauses.
    const root2 = temp("pause-off-");
    const off = await load(root2, { autoRecall: true, enrichSidecar: { enabled: false }, pressurePause: { enabled: false } });
    off.authority.lastAssemble.set(DESK, fact(850));
    await off.fire("before_prompt_build", ev, ctx);
    expect(calls.recall).toBe(2);
  });

  it("holds the inject mailbox and the enrich run while paused", async () => {
    const root = temp("pause-wired-");
    const ws = join(root, "agent-ws");
    mkdirSync(join(ws, "inject"), { recursive: true });
    writeFileSync(join(ws, "inject", "note.md"), "held note");
    const calls: Calls = { recall: 0, llm: [] };
    stub(calls);
    const { fire, authority } = await load(root, { autoRecall: false });
    authority.lastAssemble.set(DESK, fact(900));
    const out = (await fire("before_prompt_build", { prompt: "hi", messages: [] }, { sessionKey: DESK, workspaceDir: ws })) as any[];
    expect(out.map((o) => o?.prependContext ?? "").join()).not.toContain("held note");
    expect(existsSync(join(ws, "inject", "note.md"))).toBe(true);
    await fire("agent_end", turn, { agentId: "main", sessionKey: DESK, workspaceDir: ws });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.recall).toBe(0);
    authority.lastAssemble.set(DESK, fact(100));
    const later = (await fire("before_prompt_build", { prompt: "hi", messages: [] }, { sessionKey: DESK, workspaceDir: ws })) as any[];
    expect(later.map((o) => o?.prependContext ?? "").join()).toContain("held note");
  });
});

describe("topic derivations through the plugin entry", () => {
  it("a desk turn derives queries for live topics in the open ledger", async () => {
    const root = temp("deriv-wired-");
    const calls: Calls = { recall: 0, llm: [] };
    stub(calls);
    const { fire, ledger } = await load(root, { autoRecall: false, enrichSidecar: { enabled: true, deskOnly: true } });
    ledger.configureSessionLedger(root);
    const open = ledger.openSessionLedger(DESK, "main", join(root, "host.sqlite"), () => {});
    if (!open.ok) throw new Error(open.reason);
    open.db.exec(
      "INSERT INTO turns (turn_id, session_id, seq_start, seq_end, gen, advancement_key, committed_at) VALUES (1,'s',1,2,'g','k1',1);" +
        "INSERT INTO topics (topic_id, slug, label, first_seen_seq, last_seen_seq, last_seen_at, digest) VALUES (1,'backup-job','backup job',1,1,1,'nightly backup');" +
        "INSERT INTO turn_topics (turn_id, topic_id, class, source) VALUES (1,1,'topic','model');"
    );
    await fire("agent_end", turn, { agentId: "main", sessionKey: DESK });
    const { readTopicDerivations } = await import("./topic-derivations.js");
    await vi.waitFor(() => expect(readTopicDerivations(DESK).length).toBe(1));
    expect(readTopicDerivations(DESK)[0]).toMatchObject({
      slug: "backup-job",
      derivations: ["angle one", "angle two", "angle three"],
    });
    ledger.closeAllLedgers();
  });
});
