import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import registerPlugin from "./index.js";
import {
  isRoutedSession,
  loadSuitRegistry,
  readSuitModel,
  resolveSuit,
  suitDirFor,
} from "./suit-router.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

// Feature register L1: the suit router was lost in the 11-15 rebuild and desks ran on the
// shared workspace files only. These tests drive the real plugin entry, so a port that drops
// the registration fails here, not just a port that breaks the functions.

const dirs: string[] = [];
let service: ServiceConfig | undefined;

afterEach(async () => {
  await service?.stop();
  service = undefined;
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx?: PluginHookAgentContext) => unknown;

const DESK = "agent:main:telegram:group:-100500:topic:22";

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "suit-router-"));
  dirs.push(ws);
  const suits = join(ws, "suits");
  mkdirSync(join(suits, "astinus"), { recursive: true });
  mkdirSync(join(suits, "orchestrator"), { recursive: true });
  mkdirSync(join(suits, "media"), { recursive: true });
  writeFileSync(
    join(suits, "registry.json"),
    JSON.stringify({
      _comment: "comment keys are ignored",
      "*": "suits/orchestrator",
      "agent:main:telegram:group:*:topic:22": "suits/astinus",
      "agent:main:telegram:group:*:topic:192": "suits/media",
      "agent:main:telegram:group:*:topic:666": "suits/../../outside",
    }),
  );
  writeFileSync(join(suits, "astinus", "AGENTS.md"), "Astinus desk rules\n");
  writeFileSync(join(suits, "astinus", "SOUL.md"), "Astinus voice\n");
  writeFileSync(join(suits, "astinus", "tools.json"), JSON.stringify(["read", "exec"]));
  writeFileSync(join(suits, "orchestrator", "AGENTS.md"), "Orchestrator rules");
  writeFileSync(join(suits, "media", "AGENTS.md"), "Media rules");
  writeFileSync(join(suits, "media", "MODEL.md"), "# Model\n\nprimary: deepseek/deepseek-flash\n");
  return ws;
}

async function loadPlugin(suitRouter: Record<string, unknown> | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "suit-router-plugin-"));
  dirs.push(dir);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/version")) return Response.json({ api_version: "1.1.0", features: {} });
      return Response.json({});
    }),
  );
  const hooks = new Map<string, Handler[]>();
  const api: MoltbotPluginAPI = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "https://hindsight.test",
              retainQueuePath: join(dir, "queue.jsonl"),
              dynamicBankId: false,
              bankId: "b",
              autoRecall: false,
              autoRetain: false,
              logLevel: "off",
              ...(suitRouter ? { suitRouter } : {}),
            },
          },
        },
      },
    },
    registerService: (registered) => {
      service = registered;
    },
    on: (name, handler) => {
      hooks.set(name, [...(hooks.get(name) ?? []), handler as Handler]);
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  registerPlugin(api);
  await service!.start();
  const fire = async (name: string, event: unknown, ctx: PluginHookAgentContext) => {
    const results: any[] = [];
    for (const handler of hooks.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (result) results.push(result);
    }
    return results;
  };
  return { fire };
}

const promptEvent = { prompt: "hello", currentUserMessage: "hello", messages: [] };

describe("suit router wired through the plugin entry", () => {
  it("appends the desk's suit files and tools allowlist to its prompt", async () => {
    const ws = workspace();
    const { fire } = await loadPlugin({ enabled: true });
    const results = await fire("before_prompt_build", promptEvent, {
      agentId: "main",
      sessionKey: DESK,
      workspaceDir: ws,
    });
    const suit = results.find((r) => r.appendSystemContext);
    expect(suit.appendSystemContext).toContain('<suit name="suits/astinus">');
    expect(suit.appendSystemContext).toContain('<suit_file name="AGENTS.md">\nAstinus desk rules\n</suit_file>');
    expect(suit.appendSystemContext).toContain("Astinus voice");
    expect(suit.appendSystemContext).not.toContain("Orchestrator rules");
    expect(suit.toolsAllow).toEqual(["read", "exec"]);
  });

  it("sets the suit's model with provider and model split", async () => {
    const ws = workspace();
    const { fire } = await loadPlugin({ enabled: true });
    const results = await fire(
      "before_model_resolve",
      { prompt: "hi" },
      { agentId: "main", sessionKey: "agent:main:telegram:group:-100500:topic:192", workspaceDir: ws },
    );
    expect(results).toEqual([{ modelOverride: "deepseek-flash", providerOverride: "deepseek" }]);
    // A desk whose suit has no MODEL.md keeps the configured model.
    expect(
      await fire("before_model_resolve", { prompt: "hi" }, { agentId: "main", sessionKey: DESK, workspaceDir: ws }),
    ).toEqual([]);
  });

  it("is on by default (no block, or a block without enabled) and off only when disabled", async () => {
    const ws = workspace();
    for (const [config, routed] of [
      [undefined, true],
      [{}, true],
      [{ enabled: false }, false],
    ] as const) {
      const { fire } = await loadPlugin(config);
      const ctx = { agentId: "main", sessionKey: DESK, workspaceDir: ws };
      const prompt = await fire("before_prompt_build", promptEvent, ctx);
      expect(prompt.some((r) => r.appendSystemContext?.includes("<suit"))).toBe(routed);
      const modelCtx = { ...ctx, sessionKey: "agent:main:telegram:group:-100500:topic:192" };
      expect((await fire("before_model_resolve", { prompt: "hi" }, modelCtx)).length > 0).toBe(routed);
      await service?.stop();
      service = undefined;
    }
  });

  it("never routes subagent sessions or other agents", async () => {
    const ws = workspace();
    const { fire } = await loadPlugin({ enabled: true });
    for (const sessionKey of [`${DESK}:subagent:abc`, "agent:coder:telegram:group:-100500:topic:22"]) {
      const results = await fire("before_prompt_build", promptEvent, { sessionKey, workspaceDir: ws });
      expect(results.some((r) => r.appendSystemContext?.includes("<suit"))).toBe(false);
    }
  });

  it("falls back to the '*' suit for unlisted sessions", async () => {
    const ws = workspace();
    const { fire } = await loadPlugin({ enabled: true });
    const results = await fire("before_prompt_build", promptEvent, {
      sessionKey: "agent:main:telegram:group:-100500:topic:2549",
      workspaceDir: ws,
    });
    expect(results.find((r) => r.appendSystemContext).appendSystemContext).toContain("Orchestrator rules");
  });

  it("does nothing without a workspace or registry, and refuses suits outside the root", async () => {
    const ws = workspace();
    const { fire } = await loadPlugin({ enabled: true });
    expect(
      (await fire("before_prompt_build", promptEvent, { sessionKey: DESK })).some((r) =>
        r.appendSystemContext?.includes("<suit"),
      ),
    ).toBe(false);
    const empty = mkdtempSync(join(tmpdir(), "suit-router-empty-"));
    dirs.push(empty);
    expect(
      (await fire("before_prompt_build", promptEvent, { sessionKey: DESK, workspaceDir: empty })).some((r) =>
        r.appendSystemContext?.includes("<suit"),
      ),
    ).toBe(false);
    expect(
      (
        await fire("before_prompt_build", promptEvent, {
          sessionKey: "agent:main:telegram:group:-100500:topic:666",
          workspaceDir: ws,
        })
      ).some((r) => r.appendSystemContext?.includes("<suit")),
    ).toBe(false);
  });
});

describe("suit router pieces", () => {
  it("exact key beats patterns; the longer pattern beats the shorter; '*' is last", () => {
    const registry = {
      "*": "suits/default",
      "agent:main:telegram:group:*:topic:22": "suits/desk",
      "agent:main:telegram:group:-100500:topic:*": "suits/group",
      "agent:main:telegram:group:-100500:topic:7": "suits/exact",
    };
    expect(resolveSuit(registry, "agent:main:telegram:group:-100500:topic:7")?.suit).toBe("suits/exact");
    expect(resolveSuit(registry, "agent:main:telegram:group:-100500:topic:22")?.suit).toBe("suits/group");
    expect(resolveSuit(registry, "agent:main:telegram:group:-100999:topic:22")?.suit).toBe("suits/desk");
    expect(resolveSuit(registry, "agent:main:main")?.suit).toBe("suits/default");
    // '*' matches one key segment only.
    expect(resolveSuit({ "agent:main:*": "suits/x" }, "agent:main:a:b")).toBeNull();
    expect(resolveSuit({}, "agent:main:main")).toBeNull();
  });

  it("ignores comment keys and non-string values, and reloads when the registry changes", async () => {
    const ws = workspace();
    const root = join(ws, "suits");
    const first = await loadSuitRegistry(root);
    expect(first._comment).toBeUndefined();
    expect(first["*"]).toBe("suits/orchestrator");
    writeFileSync(join(root, "registry.json"), JSON.stringify({ "*": "suits/media", n: 3 }));
    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, "registry.json"), later, later);
    expect(await loadSuitRegistry(root)).toEqual({ "*": "suits/media" });
    writeFileSync(join(root, "registry.json"), "{ not json");
    const latest = new Date(Date.now() + 10000);
    utimesSync(join(root, "registry.json"), latest, latest);
    expect(await loadSuitRegistry(root)).toEqual({});
  });

  it("keeps suit directories inside the suits root", () => {
    expect(suitDirFor("/w/suits", "suits/astinus")).toMatch(/astinus$/);
    expect(suitDirFor("/w/suits", "astinus")).toMatch(/astinus$/);
    expect(suitDirFor("/w/suits", "suits/../../etc")).toBeUndefined();
    expect(suitDirFor("/w/suits", "suits/")).toBeUndefined();
  });

  it("routes only configured agents", () => {
    expect(isRoutedSession("agent:main:x", undefined)).toBe(true);
    expect(isRoutedSession("agent:ops:x", undefined)).toBe(false);
    expect(isRoutedSession("agent:ops:x", { agents: ["ops"] })).toBe(true);
    expect(isRoutedSession("agent:main:x:subagent:1", undefined)).toBe(false);
    expect(isRoutedSession("", undefined)).toBe(false);
  });

  it("reads a bare model id without a provider, and ignores MODEL.md without primary", async () => {
    const ws = workspace();
    const dir = join(ws, "suits", "media");
    writeFileSync(join(dir, "MODEL.md"), "primary: glm-5\n");
    expect(await readSuitModel(dir)).toEqual({ modelOverride: "glm-5" });
    writeFileSync(join(dir, "MODEL.md"), "notes only\n");
    expect(await readSuitModel(dir)).toBeUndefined();
  });
});
