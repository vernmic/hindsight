import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import registerPlugin, {
  readResetWindow,
  resetIdForCommittedTurn,
  type TranscriptPageReader,
} from "./index.js";
import { loadSessionState } from "./session-state.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

// #4622: `/new` and `/reset` keep the OpenClaw session id and only write a boundary
// into the same transcript. Retains kept appending to one document per session, and
// a window of N turns reached back past the boundary into the old conversation.

/** A session transcript as OpenClaw's reset-window reader sees it. */
class FakeTranscript {
  private entries: { entryId: string; seq: number; message: unknown }[] = [];
  private resetAt = 0;
  private nextId = 1;

  append(...messages: unknown[]): void {
    for (const message of messages) {
      const seq = this.nextId++;
      this.entries.push({ entryId: `e${seq}`, seq, message });
    }
  }

  reset(): void {
    this.resetAt = this.entries.length;
  }

  read: TranscriptPageReader = async ({ start, maxMessages }) => {
    const from = start === "reset-window" ? this.resetAt : 0;
    const window = this.entries.slice(from);
    return {
      kind: "page",
      entries: window.slice(0, maxMessages),
      hasMore: window.length > maxMessages,
    };
  };
}

let transcript = new FakeTranscript();
vi.mock("openclaw/plugin-sdk/context-engine-transcript-runtime", () => ({
  readSessionTranscriptVisibleMessageDelta: (params: Parameters<TranscriptPageReader>[0]) =>
    transcript.read(params),
}));

const dirs: string[] = [];
let service: ServiceConfig | undefined;

beforeEach(() => {
  transcript = new FakeTranscript();
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  vi.unstubAllGlobals();
  // Windows cannot delete an open database. The engine loads its ledger lazily, so this import
  // gets the same copy.
  (await import("./session-ledger.js")).closeAllLedgers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx?: PluginHookAgentContext) => unknown;
type Retained = { content: string; document_id: string };

type CommittingEngine = { commitTurn(params: unknown): Promise<{ status: string }> };
type PluginHost = {
  /** The host's state directory: with it (and `durableTurns`) turns are durable work items. */
  stateRoot?: string;
  register?: typeof registerPlugin;
  /** Collects what the plugin logs through the host logger (info lines). */
  logs?: string[];
};

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-reset-"));
  dirs.push(dir);
  return dir;
}

async function loadPlugin(extraConfig: Record<string, unknown> = {}, host: PluginHost = {}) {
  const dir = tempDir();
  const retained: Retained[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url.endsWith("/version")) {
        return Response.json({ api_version: "1.1.0", features: { store_document_text: true } });
      }
      if (request.method === "POST" && request.url.includes("/memories")) {
        const body = (await request.json()) as { items: Retained[]; operation_id?: string };
        retained.push(...body.items);
        // Durable delivery (P4): async acceptance names its operation; status reports terminal.
        return Response.json({
          success: true,
          bank_id: "b",
          items_count: 1,
          async: true,
          operation_id: body.operation_id ?? "op-legacy",
        });
      }
      const operation = /\/operations\/([^/?]+)$/.exec(request.url);
      if (operation) {
        return Response.json({
          operation_id: decodeURIComponent(operation[1]),
          status: "completed",
        });
      }
      return Response.json({});
    })
  );
  const hooks = new Map<string, Handler>();
  let engine: (() => unknown) | undefined;
  const api = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "https://hindsight.test",
              retainQueuePath: join(dir, "queue.jsonl"),
              // A turn that ends while a delivery pass runs waits for the next pass.
              retainQueueFlushIntervalMs: 20,
              dynamicBankId: false,
              bankId: "b",
              autoRecall: false,
              logLevel: "off",
              ...extraConfig,
            },
          },
        },
      },
    },
    ...(host.stateRoot ? { runtime: { state: { resolveStateDir: () => host.stateRoot } } } : {}),
    registerContextEngine: (_id: string, factory: () => unknown) => {
      engine = factory;
    },
    registerService: (registered: ServiceConfig) => {
      service = registered;
    },
    on: (name: string, handler: unknown) => {
      hooks.set(name, handler as Handler);
    },
    logger: {
      info: (message: string) => {
        host.logs?.push(String(message));
      },
      warn: () => {},
      error: () => {},
    },
  } as unknown as MoltbotPluginAPI;
  (host.register ?? registerPlugin)(api);
  await service!.start();
  return { hooks, retained, engine: () => engine!() as CommittingEngine };
}

const ctx = {
  agentId: "main",
  sessionKey: "agent:main:discord:direct:u1",
  sessionId: "s1",
  messageProvider: "discord",
  channelId: "direct:u1",
  senderId: "u1",
} as PluginHookAgentContext;
const sessionDoc = "openclaw:agent:main:discord:direct:u1";

const turn = (n: string) => [
  { role: "user", content: `question ${n}` },
  { role: "assistant", content: `answer ${n}` },
];

/** One agent turn: the host saves it, then fires agent_end with the full history. */
async function runTurn(
  hooks: Map<string, Handler>,
  history: unknown[],
  n: string,
  extraCtx: Record<string, unknown> = {}
) {
  const messages = turn(n);
  transcript.append(...messages);
  history.push(...messages);
  await hooks.get("agent_end")!({ success: true, messages: [...history] }, {
    ...ctx,
    runId: `run-${n}`,
    ...extraCtx,
  } as PluginHookAgentContext);
}

describe("retain after /new or /reset (#4622)", () => {
  it("keeps the session document until the first reset, then starts a new one per reset", async () => {
    const { hooks, retained } = await loadPlugin();
    const history: unknown[] = [];
    await runTurn(hooks, history, "1");
    transcript.reset();
    await runTurn(hooks, history, "2");
    await runTurn(hooks, history, "3");
    transcript.reset();
    await runTurn(hooks, history, "4");

    // agent_end returns once the retain is queued; delivery runs in the background.
    await vi.waitFor(() => expect(retained).toHaveLength(4));
    expect(retained.map((r) => r.document_id)).toEqual([
      sessionDoc,
      `${sessionDoc}:reset:e3`,
      `${sessionDoc}:reset:e3`,
      `${sessionDoc}:reset:e7`,
    ]);
  });

  it("never takes turns from before the reset into a window", async () => {
    const { hooks, retained } = await loadPlugin({ retainEveryNTurns: 2, retainOverlapTurns: 1 });
    const history: unknown[] = [];
    await runTurn(hooks, history, "1");
    await runTurn(hooks, history, "2");
    transcript.reset();
    await runTurn(hooks, history, "3");
    await runTurn(hooks, history, "4");

    await vi.waitFor(() => expect(retained).toHaveLength(2));
    expect(retained[1].document_id).toBe(`${sessionDoc}:reset:e5`);
    expect(retained[1].content).toContain("question 3");
    expect(retained[1].content).toContain("question 4");
    expect(retained[1].content).not.toContain("question 2");
  });

  it("flushes the turns before a reset into the document they belong to", async () => {
    const { hooks, retained } = await loadPlugin({ retainEveryNTurns: 3 });
    const history: unknown[] = [];
    await runTurn(hooks, history, "1");
    transcript.reset();
    await runTurn(hooks, history, "2");
    await runTurn(hooks, history, "3");
    await runTurn(hooks, history, "4");
    await runTurn(hooks, history, "5");
    // /new: the host writes the next boundary, then closes the window that ended.
    transcript.reset();
    await hooks.get("session_end")!(
      { sessionId: "s1", sessionKey: ctx.sessionKey, reason: "new", messages: turn("5") },
      ctx
    );

    await vi.waitFor(() => expect(retained).toHaveLength(2));
    expect(retained.map((r) => r.document_id)).toEqual([
      `${sessionDoc}:reset:e3`,
      `${sessionDoc}:reset:e3`,
    ]);
    expect(retained[1].content).toContain("question 5");
  });
});

// The retain above works from the transcript, so it can ask the host where the window starts. A
// durable turn is delivered from the session state, maybe after another /new or a restart, when
// the host only knows the newest window.
describe("durable turns keep the document of the window they ran in", () => {
  const key = ctx.sessionKey!;
  const durable = { durableTurns: true };
  /** Capture ids of the turns whose text reached the server. */
  const sentIds = (retained: Retained[]) =>
    [
      ...retained
        .map((r) => r.content)
        .join("\n")
        .matchAll(/question (\d+)/g),
    ].map((m) => `run-${m[1]}`);
  const settled = async (root: string, retained: Retained[], count: number) => {
    await vi.waitFor(() => {
      expect(retained).toHaveLength(count);
      expect(loadSessionState(root, key).deliveredCaptureIds).toHaveLength(
        sentIds(retained).length
      );
    });
    return loadSessionState(root, key);
  };

  it("sends a turn captured before /new to the old document and later turns to the new one", async () => {
    const root = tempDir();
    const { hooks, retained } = await loadPlugin(
      { ...durable, retainEveryNTurns: 3 },
      { stateRoot: root }
    );
    const history: unknown[] = [];
    await runTurn(hooks, history, "1");
    await runTurn(hooks, history, "2");
    expect(retained).toHaveLength(0);
    transcript.reset();
    await runTurn(hooks, history, "3");

    // The closed window goes out whole; the turn after /new still waits for its cadence.
    let state = await settled(root, retained, 1);
    expect(retained[0].document_id).toBe(sessionDoc);
    expect(sentIds(retained)).toEqual(["run-1", "run-2"]);
    expect(state.deliveredCaptureIds).toEqual(["run-1", "run-2"]);
    expect(state.pendingLegacy.map((item) => [item.id, item.resetId])).toEqual([["run-3", "e5"]]);

    await runTurn(hooks, history, "4");
    await runTurn(hooks, history, "5");
    state = await settled(root, retained, 2);
    expect(retained[1].document_id).toBe(`${sessionDoc}:reset:e5`);
    expect(sentIds(retained)).toEqual(["run-1", "run-2", "run-3", "run-4", "run-5"]);
    expect(state.deliveredCaptureIds).toEqual(sentIds(retained));
    expect(state.pendingLegacy).toEqual([]);
  });

  it("knows the old window after another reset and a restart into a fresh module copy", async () => {
    const root = tempDir();
    const config = { ...durable, retainEveryNTurns: 2 };
    const before = await loadPlugin(config, { stateRoot: root });
    const history: unknown[] = [];
    transcript.append(...turn("0"));
    transcript.reset();
    await runTurn(before.hooks, history, "1");
    expect(before.retained).toHaveLength(0);
    await service!.stop();

    transcript.reset();
    vi.resetModules();
    const { default: register } = await import("./index.js");
    const after = await loadPlugin(config, { stateRoot: root, register });
    await runTurn(after.hooks, history, "2");
    // session_end closes what is left below the cadence, each turn in its own document.
    await after.hooks.get("session_end")!({ sessionId: "s1", sessionKey: key, reason: "new" }, ctx);

    const state = await settled(root, after.retained, 2);
    expect(after.retained.map((r) => [r.document_id, sentIds([r])])).toEqual([
      [`${sessionDoc}:reset:e3`, ["run-1"]],
      [`${sessionDoc}:reset:e5`, ["run-2"]],
    ]);
    expect(state.deliveredCaptureIds).toEqual(["run-1", "run-2"]);
    expect(state.pendingLegacy).toEqual([]);
  });

  it("leaves a turn pending, not delivered, when its batch is not sent", async () => {
    const root = tempDir();
    const { hooks, retained } = await loadPlugin(
      // Only assistant text is retained, so a turn without any has nothing to send.
      { ...durable, retainRoles: ["assistant"] },
      { stateRoot: root }
    );
    const silent = { role: "user", content: "question 1" };
    transcript.append(silent);
    await hooks.get("agent_end")!({ success: true, messages: [silent] }, {
      ...ctx,
      runId: "run-1",
    } as PluginHookAgentContext);
    transcript.reset();
    await runTurn(hooks, [silent], "2");

    await vi.waitFor(() =>
      expect(loadSessionState(root, key).deliveredCaptureIds).toEqual(["run-2"])
    );
    expect(retained.map((r) => r.document_id)).toEqual([`${sessionDoc}:reset:e2`]);
    expect(loadSessionState(root, key).pendingLegacy.map((item) => item.id)).toEqual(["run-1"]);
  });

  it("settles a window the quality gate rejects as skipped, with one log line", async () => {
    const root = tempDir();
    const logs: string[] = [];
    const { hooks, retained } = await loadPlugin(
      { ...durable, retainEveryNTurns: 3, retainQualityGate: true, logLevel: "info" },
      { stateRoot: root, logs }
    );
    const history: unknown[] = [];
    const chitchat = [
      { role: "user", content: "thanks!" },
      { role: "assistant", content: "you're welcome" },
    ];
    transcript.append(...chitchat);
    history.push(...chitchat);
    await hooks.get("agent_end")!({ success: true, messages: [...history] }, {
      ...ctx,
      runId: "run-g1",
    } as PluginHookAgentContext);
    expect(loadSessionState(root, key).pendingLegacy.map((item) => item.id)).toEqual(["run-g1"]);

    // /new closes the window; the next turn delivers it, and the quality gate rejects it.
    transcript.reset();
    await runTurn(hooks, history, "2");

    await vi.waitFor(() =>
      expect(loadSessionState(root, key).pendingLegacy.map((item) => item.id)).toEqual(["run-2"])
    );
    const state = loadSessionState(root, key);
    expect(state.deliveredCaptureIds).toEqual(["run-g1"]);
    expect(retained).toHaveLength(0);
    const gateLines = logs.filter((line) => line.includes("quality gate"));
    expect(gateLines).toHaveLength(1);
    expect(gateLines[0]).toContain("short chitchat");
  });

  it("commits a turn into the window it ran in, also when the commit arrives after /new", async () => {
    const root = tempDir();
    const { hooks, retained, engine } = await loadPlugin(durable, { stateRoot: root });
    const commit = (n: string, start: number) =>
      engine().commitTurn({
        sessionKey: key,
        sessionId: "s1",
        advancementKey: `turn-${n}`,
        admission: { rawSeq: start, agentId: "main" },
        terminal: { rawSeq: start + 1, generation: "g" },
        messages: turn(n),
      });
    const owned = (n: string) => ({
      contextEngineTurn: { enginePluginId: "hindsight-openclaw", logicalTurnId: `turn-${n}` },
    });
    const history: unknown[] = [];
    transcript.append(...turn("0"));
    transcript.reset();
    // The host accepted turn 1 but still owes its commit when the user resets.
    await runTurn(hooks, history, "1", owned("1"));
    transcript.reset();
    transcript.append(...turn("2"));
    expect(await commit("1", 3)).toEqual({ status: "committed" });
    expect(await commit("2", 5)).toEqual({ status: "committed" });
    expect(
      loadSessionState(root, key).pendingRetain.map((range) => [range.key, range.resetId])
    ).toEqual([
      ["turn-1", "e3"],
      ["turn-2", "e5"],
    ]);

    await hooks.get("session_end")!({ sessionId: "s1", sessionKey: key, reason: "new" }, ctx);
    await vi.waitFor(() => expect(loadSessionState(root, key).pendingRetain).toEqual([]));
    expect(retained.map((r) => [r.document_id, sentIds([r])])).toEqual([
      [`${sessionDoc}:reset:e3`, ["run-1"]],
      [`${sessionDoc}:reset:e5`, ["run-2"]],
    ]);
  });

  it("does not give a turn the id of a window that started after it", async () => {
    const load = async () => transcript.read;
    const ref = { sessionKey: key, sessionId: "s1", agentId: "main" };
    transcript.append(...turn("1"));
    expect(await resetIdForCommittedTurn({ ...ref, endSeq: 2 }, load)).toBeUndefined();
    transcript.reset();
    transcript.append(...turn("2"));
    expect(await resetIdForCommittedTurn({ ...ref, endSeq: 4 }, load)).toBe("e3");
    expect(await resetIdForCommittedTurn({ ...ref, endSeq: 2 }, load)).toBeUndefined();
  });
});

describe("readResetWindow", () => {
  const load = async () => transcript.read;

  it("names no reset while the session was never reset", async () => {
    transcript.append(...turn("1"));
    expect(await readResetWindow(ctx, 10, load)).toEqual({
      resetId: undefined,
      messageCount: 2,
      firstSeq: 1,
    });
  });

  it("counts the window only when it read all of it", async () => {
    transcript.append(...turn("1"));
    transcript.reset();
    transcript.append(...turn("2"), ...turn("3"));
    const window = { resetId: "e3", firstSeq: 3 };
    expect(await readResetWindow(ctx, 10, load)).toEqual({ ...window, messageCount: 4 });
    expect(await readResetWindow(ctx, 2, load)).toEqual({ ...window, messageCount: undefined });
  });

  it("gives up, keeping the old behaviour, when it cannot place the reset", async () => {
    transcript.append(...turn("1"));
    transcript.reset();
    // Nothing after the boundary yet.
    expect(await readResetWindow(ctx, 10, load)).toBeUndefined();
    // Host without the reader, or a context without a session id.
    expect(await readResetWindow(ctx, 10, async () => undefined)).toBeUndefined();
    expect(await readResetWindow({ ...ctx, sessionId: undefined }, 10, load)).toBeUndefined();
    const failing: TranscriptPageReader = async () => {
      throw new Error("storage unavailable");
    };
    expect(await readResetWindow(ctx, 10, async () => failing)).toBeUndefined();
    const rebuilding: TranscriptPageReader = async () => ({ kind: "unavailable" });
    expect(await readResetWindow(ctx, 10, async () => rebuilding)).toBeUndefined();
  });
});
