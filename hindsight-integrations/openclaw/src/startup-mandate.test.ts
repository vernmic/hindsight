import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import registerPlugin from "./index.js";
import { createStartupMandate, DEFAULT_STARTUP_MANDATE, startupMandateBlock } from "./startup-mandate.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

// Feature register L4: the startup mandate was lost in the 11-15 rebuild. The wired tests drive
// the real plugin entry, so dropping the registration fails here.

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

async function loadPlugin(startupMandate: Record<string, unknown> | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "startup-mandate-plugin-"));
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
              ...(startupMandate ? { startupMandate } : {}),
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

describe("startup mandate wired through the plugin entry", () => {
  it("is on by default: each session's first prompt gets the original block, later prompts do not", async () => {
    const build = await loadPlugin(undefined);
    const first = await build({ sessionKey: DESK });
    expect(first).toContain(`<startup_mandate>\n${DEFAULT_STARTUP_MANDATE}\n</startup_mandate>`);
    expect(first).toContain("1. Read todos.md, NEXT_SESSION.md, and gateway.md before responding.");
    expect(await build({ sessionKey: DESK })).not.toContain("<startup_mandate>");
    expect(await build({ sessionKey: OTHER })).toContain("<startup_mandate>");
  });

  it("uses configured text and stays off when disabled", async () => {
    const custom = await loadPlugin({ text: "Read the desk plan first." });
    expect(await custom({ sessionKey: DESK })).toContain(
      "<startup_mandate>\nRead the desk plan first.\n</startup_mandate>"
    );
    await service?.stop();
    service = undefined;
    const off = await loadPlugin({ enabled: false });
    expect(await off({ sessionKey: DESK })).not.toContain("<startup_mandate>");
  });
});

describe("startup mandate unit", () => {
  it("skips prompts without a session key and re-arms only in a new process", () => {
    let options: { enabled?: boolean } | undefined;
    const mandate = createStartupMandate(() => options);
    expect(mandate.forPrompt(undefined)).toBeNull();
    expect(mandate.forPrompt(DESK)).toBe(startupMandateBlock(undefined));
    expect(mandate.forPrompt(DESK)).toBeNull();
    options = { enabled: false };
    expect(mandate.forPrompt(OTHER)).toBeNull();
    expect(createStartupMandate(() => undefined).forPrompt(DESK)).not.toBeNull();
  });
});
