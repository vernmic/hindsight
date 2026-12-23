import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Wired paths for feature register L12 (retain topic tags) and the remember trigger: the real
// plugin registration, the real agent_end / before_prompt_build handlers, durable session state
// on disk; only the HTTP boundary and the ledger topic read are synthetic.

let root = "";
const AUTHORITIES = Symbol.for("@vectorize-io/hindsight-openclaw/lifecycle-authorities");
beforeEach(() => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), "retain-topics-"));
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "ok", api_version: "0.10.0", features: {} }))
    )
  );
});
afterEach(() => {
  vi.doUnmock("./session-ledger.js");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as Record<symbol, unknown>)[AUTHORITIES];
  rmSync(root, { recursive: true, force: true });
});

async function boot(extra: Record<string, unknown>, topics: string[]) {
  vi.doMock("./session-ledger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./session-ledger.js")>()),
    readTopicsForRanges: (_key: string, ranges: Array<{ start: number; end: number }>) => ({
      slugs: topics,
      uncovered: topics.length ? [] : ranges,
    }),
  }));
  const mod = await import("./index.js");
  const { lifecycleAuthorityFor } = await import("./lifecycle-authority.js");
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>>();
  let service!: { start(): Promise<void>; stop(): Promise<void> };
  mod.default({
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "http://synthetic-api.invalid:8888",
              autoRecall: false,
              autoRetain: true,
              durableTurns: true,
              dynamicBankGranularity: ["agent"],
              logLevel: "error",
              ...extra,
            },
          },
        },
      },
    },
    runtime: { state: { resolveStateDir: () => root } },
    registerService: (value: typeof service) => {
      service = value;
    },
    registerContextEngine: () => {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  await service.start();
  const authority = lifecycleAuthorityFor(root);
  const send = vi
    .spyOn(authority.client!, "retain")
    .mockImplementation(
      async (_bank, _content, options) =>
        ({ success: true, async: true, operation_id: options?.operationId }) as never
    );
  return { handlers, service, send, authority };
}

async function seedRange(sessionKey: string) {
  const { updateSessionState } = await import("./session-state.js");
  updateSessionState(root, sessionKey, (s) => ({
    ...s,
    pendingRetain: [
      {
        start: 12,
        end: 30,
        key: "turn-a",
        at: Date.now(),
        messages: [
          { role: "user", content: "Move the plugin install record to a path source." },
          { role: "assistant", content: "Done: the record now points at the release folder." },
        ],
      },
    ],
  }));
}

const ctx = {
  agentId: "main",
  sessionKey: "agent:main:telegram:group:-100:topic:9",
  messageProvider: "telegram",
};
const turn = {
  messages: [
    { role: "user", content: "Check the install record again." },
    { role: "assistant", content: "It still reads source path." },
  ],
};

it("L12: a drained range with ledger topics goes to its own document, tagged with those topics only", async () => {
  const h = await boot({}, ["plugin-install-record", "hindsight-upgrade"]);
  try {
    await seedRange(ctx.sessionKey);
    for (const fn of h.handlers.get("agent_end")!) await fn(turn, ctx);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const [, , options] = h.send.mock.calls[0] as unknown as [string, string, any];
    expect(options.documentId).toMatch(/:range:12-30$/);
    expect(options.updateMode).toBeUndefined();
    expect(options.tags).toEqual(["topic:hindsight-upgrade", "topic:plugin-install-record"]);
  } finally {
    await h.service.stop();
  }
}, 15000);

it("L12 positive control: with the switch off the same retain appends to the session document untagged", async () => {
  const h = await boot({ retainTopicTags: { enabled: false } }, ["plugin-install-record"]);
  try {
    await seedRange(ctx.sessionKey);
    for (const fn of h.handlers.get("agent_end")!) await fn(turn, ctx);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const [, , options] = h.send.mock.calls[0] as unknown as [string, string, any];
    expect(options.documentId).not.toMatch(/:range:/);
    expect(options.tags).toBeUndefined();
  } finally {
    await h.service.stop();
  }
}, 15000);

it("L12: no ledger topics keeps the session-append path", async () => {
  const h = await boot({}, []);
  try {
    await seedRange(ctx.sessionKey);
    for (const fn of h.handlers.get("agent_end")!) await fn(turn, ctx);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const [, , options] = h.send.mock.calls[0] as unknown as [string, string, any];
    expect(options.documentId).not.toMatch(/:range:/);
    expect(options.tags).toBeUndefined();
  } finally {
    await h.service.stop();
  }
}, 15000);

it("remember: the registered before_prompt_build saves at once through the bank client and notes it", async () => {
  const h = await boot({}, []);
  try {
    const results = [];
    for (const fn of h.handlers.get("before_prompt_build")!) {
      results.push(
        await fn({ currentUserMessage: "remember that deploys wait for idle desks" }, ctx)
      );
    }
    expect(h.send).toHaveBeenCalledTimes(1);
    const [, content, options] = h.send.mock.calls[0] as unknown as [string, string, any];
    expect(content).toBe("deploys wait for idle desks");
    expect(options.documentId).toMatch(/:remember:[0-9a-f]{16}$/);
    expect(options.tags).toContain("remember");
    const notes = results
      .map((r: any) => r?.prependContext)
      .filter(
        (p: unknown): p is string => typeof p === "string" && p.includes("<hindsight_saved>")
      );
    expect(notes).toHaveLength(1);
  } finally {
    await h.service.stop();
  }
}, 15000);

it("remember positive control: disabled in config, nothing is saved", async () => {
  const h = await boot({ remember: { enabled: false } }, []);
  try {
    for (const fn of h.handlers.get("before_prompt_build")!) {
      await fn({ currentUserMessage: "remember that deploys wait for idle desks" }, ctx);
    }
    expect(h.send).not.toHaveBeenCalled();
  } finally {
    await h.service.stop();
  }
}, 15000);
