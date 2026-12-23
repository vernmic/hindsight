import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import registerPlugin from "./index.js";
import { drainInjectFolder, keyedFileName, writeInjectError } from "./inject-folder.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

// Feature register L2 and L3: the inject folder reader and the heartbeat file were lost in the
// 11-15 rebuild. These drive the real plugin entry, so dropping the registration fails here.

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
const OTHER = "agent:main:telegram:group:-100500:topic:2";

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "inject-folder-"));
  dirs.push(ws);
  mkdirSync(join(ws, "inject", "astinus"), { recursive: true });
  return ws;
}

async function loadPlugin(injectFolder: Record<string, unknown> | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "inject-folder-plugin-"));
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
              ...(injectFolder ? { injectFolder } : {}),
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
  return async (ctx: PluginHookAgentContext): Promise<string> => {
    const out: string[] = [];
    for (const handler of hooks.get("before_prompt_build") ?? []) {
      const result = (await handler({ prompt: "hi", messages: [] }, ctx)) as any;
      if (result?.prependContext) out.push(result.prependContext);
    }
    return out.join("\n");
  };
}

describe("inject folder wired through the plugin entry", () => {
  it("delivers a mailbox file once, then it is gone", async () => {
    const ws = workspace();
    writeFileSync(join(ws, "inject", "note.md"), "Check the backup job");
    const build = await loadPlugin({ enabled: true });
    const first = await build({ sessionKey: DESK, workspaceDir: ws });
    expect(first).toContain('<injected file="note.md">\nCheck the backup job\n</injected file="note.md">');
    expect(existsSync(join(ws, "inject", "note.md"))).toBe(false);
    expect(await build({ sessionKey: DESK, workspaceDir: ws })).not.toContain("injected file");
  });

  it("gives a keyed file only to its own session and never serves a stale one", async () => {
    const ws = workspace();
    const keyed = join(ws, "inject", "astinus", keyedFileName(DESK));
    writeFileSync(keyed, "fresh enrich");
    const build = await loadPlugin({ enabled: true });
    expect(await build({ sessionKey: OTHER, workspaceDir: ws })).not.toContain("fresh enrich");
    expect(existsSync(keyed)).toBe(true);
    expect(await build({ sessionKey: DESK, workspaceDir: ws })).toContain("fresh enrich");
    expect(existsSync(keyed)).toBe(false);

    writeFileSync(keyed, "five weeks old");
    const old = new Date(Date.now() - 7 * 3600 * 1000);
    utimesSync(keyed, old, old);
    expect(await build({ sessionKey: DESK, workspaceDir: ws })).not.toContain("five weeks old");
    expect(existsSync(keyed)).toBe(false);
  });

  it("gives heartbeat sessions the heartbeat file every turn and keeps it", async () => {
    const ws = workspace();
    writeFileSync(join(ws, "heartbeat-full.md"), "Heartbeat checklist");
    const build = await loadPlugin({ enabled: true });
    for (let i = 0; i < 2; i++) {
      expect(await build({ sessionKey: `${DESK}:heartbeat`, workspaceDir: ws })).toContain(
        "Heartbeat checklist",
      );
    }
    expect(existsSync(join(ws, "heartbeat-full.md"))).toBe(true);
    expect(await build({ sessionKey: DESK, workspaceDir: ws })).not.toContain("Heartbeat checklist");
  });

  it("is on by default (no block, or a block without enabled) and off only when disabled", async () => {
    for (const [config, delivered] of [
      [undefined, true],
      [{}, true],
      [{ enabled: false }, false],
    ] as const) {
      const ws = workspace();
      writeFileSync(join(ws, "inject", "note.md"), "x");
      const build = await loadPlugin(config);
      expect((await build({ sessionKey: DESK, workspaceDir: ws })).includes("injected file")).toBe(delivered);
      expect(existsSync(join(ws, "inject", "note.md"))).toBe(!delivered);
      await service?.stop();
      service = undefined;
    }
  });
});

describe("inject folder drain", () => {
  it("skips dotfiles and other directories; the flat enrich fallback only without a key", async () => {
    const ws = workspace();
    const dir = join(ws, "inject");
    writeFileSync(join(dir, ".turn-start.json"), "{}");
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "other", "x.md"), "nested");
    writeFileSync(join(dir, "astinus-context.md"), "flat enrich");
    expect(await drainInjectFolder({ dir, sessionKey: DESK })).toEqual([]);
    expect(existsSync(join(dir, "astinus-context.md"))).toBe(true);
    const keyless = await drainInjectFolder({ dir, sessionKey: undefined });
    expect(keyless.join()).toContain("flat enrich");
    expect(existsSync(join(dir, ".turn-start.json"))).toBe(true);
    expect(existsSync(join(dir, "other", "x.md"))).toBe(true);
  });

  it("a missing mailbox is not an error", async () => {
    expect(await drainInjectFolder({ dir: join(tmpdir(), "no-such-inject-dir-x9"), sessionKey: DESK })).toEqual([]);
  });

  it("an error note written to the mailbox is delivered on the next drain", async () => {
    const ws = workspace();
    const dir = join(ws, "inject");
    await writeInjectError(dir, "suit-router-prompt", new Error("registry unreadable"));
    expect(readdirSync(dir).some((f) => f.startsWith("err-suit-router-prompt-"))).toBe(true);
    const drained = await drainInjectFolder({ dir, sessionKey: DESK });
    expect(drained.join()).toContain("## Error: suit-router-prompt");
    expect(drained.join()).toContain("registry unreadable");
  });
});
