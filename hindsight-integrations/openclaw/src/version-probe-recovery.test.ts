// #7066: one failed /version probe at start used to leave retain on per-turn
// document ids until the gateway restarted.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

const tempDirs: string[] = [];
let service: ServiceConfig | undefined;
let mod: typeof import("./index.js");

// The capability flags are module state: each test gets a fresh module.
beforeEach(async () => {
  vi.resetModules();
  mod = await import("./index.js");
});
const isAppendModeSupported = () => mod.isAppendModeSupported();

afterEach(async () => {
  await service?.stop?.();
  service = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `/version` answers with the queued outcomes in order, then with `then`. */
function installServer(outcomes: Array<"down" | 503 | 404>, then: "up" | "down" = "up") {
  const versionOutcomes = [...outcomes];
  let after = then;
  const retainBodies: Array<Record<string, unknown>> = [];
  let versionRequests = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (request.url.endsWith("/health")) return json({ status: "ok" });
      if (request.url.endsWith("/version")) {
        versionRequests++;
        const outcome = versionOutcomes.shift() ?? after;
        if (outcome === "down") throw new Error("connect ECONNREFUSED");
        if (typeof outcome === "number") return json({ detail: "nope" }, outcome);
        return json({ api_version: "1.2.3", features: { store_document_text: true } });
      }
      if (request.method === "POST" && request.url.includes("/memories")) {
        const body = JSON.parse(await request.clone().text()) as Record<string, unknown>;
        retainBodies.push(body);
        return json({ success: true, bank_id: "b", items_count: 1, async: true });
      }
      throw new Error(`unexpected request: ${request.method} ${request.url}`);
    })
  );
  return {
    retained: (index: number) =>
      (retainBodies[index].items as Array<{ update_mode?: string; document_id?: string }>)[0],
    retainCount: () => retainBodies.length,
    versionRequests: () => versionRequests,
    bringUp: () => {
      versionOutcomes.length = 0;
      after = "up";
    },
  };
}

const SESSION_KEY = "agent:main:discord:direct:probe";

function startPlugin() {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-version-probe-"));
  tempDirs.push(dir);
  const warnings: string[] = [];
  let agentEnd: ((event: unknown, ctx?: PluginHookAgentContext) => unknown) | undefined;
  const api: MoltbotPluginAPI = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: "https://hindsight.test",
              retainQueuePath: join(dir, "retains.jsonl"),
              dynamicBankId: false,
              bankId: "probe-bank",
              autoRecall: false,
              autoRetain: true,
              logLevel: "warning",
            },
          },
        },
      },
    },
    registerService(config) {
      service = config;
    },
    on(event, handler) {
      if (event === "agent_end") agentEnd = handler;
    },
    logger: {
      info: () => undefined,
      warn: (msg: string) => warnings.push(msg),
      error: () => undefined,
    },
  };
  mod.default(api);
  return {
    warnings,
    turn: async (text: string) => {
      await agentEnd?.(
        {
          success: true,
          messages: [
            { role: "user", content: text },
            { role: "assistant", content: "Noted." },
          ],
        },
        {
          agentId: "main",
          sessionKey: SESSION_KEY,
          messageProvider: "discord",
          channelId: "direct:probe",
          senderId: "user:probe",
        } as PluginHookAgentContext
      );
    },
  };
}

it("start() does not wait on an unanswered /version; the next retain asks again and appends", async () => {
  // Nothing advances these timers, so a retry delay inside start() would hang this test.
  vi.useFakeTimers();
  const server = installServer(["down", 503]);
  const plugin = startPlugin();
  await service!.start();

  // One request for init, one for the health recheck.
  expect(server.versionRequests()).toBe(2);
  expect(vi.getTimerCount()).toBe(1); // the queue flush interval only
  expect(isAppendModeSupported()).toBe(false);

  await plugin.turn("First turn.");
  expect(server.versionRequests()).toBe(3);
  expect(isAppendModeSupported()).toBe(true);
  // agent_end returns once the retain is queued; delivery runs in the background.
  await vi.waitFor(() => expect(server.retainCount()).toBe(1));
  expect(server.retained(0)).toMatchObject({
    update_mode: "append",
    document_id: `openclaw:${SESSION_KEY}`,
  });
});

it("names why /version failed, then recovers on the next turn without a restart", async () => {
  vi.useFakeTimers();
  const server = installServer([], "down");
  const plugin = startPlugin();
  await service!.start();

  expect(isAppendModeSupported()).toBe(false);
  // The start probe and the health recheck each ask once; only one warning.
  expect(server.versionRequests()).toBe(2);
  const probeWarnings = plugin.warnings.filter((w) => w.includes("/version"));
  expect(probeWarnings).toHaveLength(1);
  expect(probeWarnings[0]).toContain("ECONNREFUSED");

  server.bringUp();
  await plugin.turn("After the API came back.");
  await vi.waitFor(() => expect(server.retainCount()).toBe(1));
  expect(isAppendModeSupported()).toBe(true);
  expect(server.retained(0).update_mode).toBe("append");
});

it("does not retry a 4xx: the server answered, so it is treated as legacy", async () => {
  vi.useFakeTimers();
  const server = installServer([404, 404]);
  const plugin = startPlugin();
  await service!.start();

  // One request per probe (start + health recheck), no retries.
  expect(server.versionRequests()).toBe(2);
  expect(isAppendModeSupported()).toBe(false);
  expect(plugin.warnings.some((w) => w.includes("HTTP 404"))).toBe(true);
});
