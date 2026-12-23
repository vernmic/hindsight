import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./index.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

const KEY = "test-key-not-real";
const DESK_KEY = "agent:main:telegram:group:-1:topic:9";
const INTERNAL_KEY =
  "agent:main:internal-session-effects:skill-workshop-review_a37f417e-a2a1-48ec-b417-ba-9342d980dc73a023";
const INTERNAL_HEARTBEAT_KEY = `${INTERNAL_KEY}:heartbeat`;
const MSG = "How did we fix the gateway liveness?";

function jevReply(nouls: Record<string, number>) {
  const answers = Object.fromEntries(
    Object.entries(nouls).map(([k, n]) => [k, { type: "noul", noul: n }])
  );
  return new Response(
    JSON.stringify({ answers, model: "typesafe/jev-1.16-20261216", usage: { input_tokens: 100 } }),
    { headers: { "Content-Type": "application/json" } }
  );
}

describe("skipInternalSessions through the plugin entry", () => {
  let service: ServiceConfig;
  let hooks: Map<string, Parameters<MoltbotPluginAPI["on"]>[1]>;
  let directory: string;
  const jevBodies: Array<{
    model: string;
    state: string;
    questions: Record<string, { instructions: Record<string, string> }>;
  }> = [];
  let recallSpy: ReturnType<typeof vi.spyOn>;

  const pool = {
    results: [
      { id: "m-a", text: "Alpha memory about the gateway fix", type: "observation" as const },
      { id: "m-b", text: "Bravo memory, unrelated", type: "observation" as const },
      { id: "m-c", text: "Charlie memory with the liveness checks", type: "observation" as const },
    ],
  };

  async function load(skipInternalSessions?: boolean) {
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
                recallTimeoutMs: 1000,
                recallTopK: 2,
                retainQueuePath: join(directory, "queue.jsonl"),
                logLevel: "error",
                recallTrigger: "every-build",
                ...(skipInternalSessions === undefined ? {} : { skipInternalSessions }),
                jevRecallGate: {
                  apiKey: KEY,
                  logPath: join(directory, "jev.jsonl"),
                  chooseQuery: false,
                  shadowModel: "",
                },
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
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hindsight-skip-internal-"));
    jevBodies.length = 0;
    recallSpy = vi.spyOn(HindsightClient.prototype, "recall").mockResolvedValue(pool as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!String(url).endsWith("/v1/systemone")) {
          return new Response(
            JSON.stringify({ api_version: "0.10.0", features: { store_document_text: true } }),
            { headers: { "Content-Type": "application/json" } }
          );
        }
        const body = JSON.parse(String(init?.body));
        jevBodies.push(body);
        const nouls = Object.fromEntries(
          Object.keys(body.questions).map((k) => [
            k,
            k.startsWith("r") ? 0.1 : k === "m0" ? 0.9 : k === "m2" ? 0.7 : 0.1,
          ])
        );
        return jevReply(nouls);
      })
    );
  });

  afterEach(async () => {
    await service.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });

  const ctxFor = (sessionKey: string): PluginHookAgentContext => ({
    agentId: "main",
    sessionKey,
    messageProvider: "telegram",
    channelId: "test",
    senderId: "test",
  });

  const fireRecall = async (sessionKey: string) => {
    const out = await hooks.get("before_prompt_build")!(
      { rawMessage: MSG, messages: [] },
      ctxFor(sessionKey)
    );
    return out as { prependContext?: string } | undefined;
  };

  it("makes no recall and no Jev request for an internal key with the switch on by default", async () => {
    await load();
    expect(await fireRecall(INTERNAL_KEY)).toBeUndefined();
    expect(recallSpy).not.toHaveBeenCalled();
    expect(jevBodies).toEqual([]);
  });

  it("skips the heartbeat form of an internal key too", async () => {
    await load();
    expect(await fireRecall(INTERNAL_HEARTBEAT_KEY)).toBeUndefined();
    expect(recallSpy).not.toHaveBeenCalled();
    expect(jevBodies).toEqual([]);
  });

  it("still recalls a desk key", async () => {
    await load();
    const out = await fireRecall(DESK_KEY);
    expect(recallSpy).toHaveBeenCalled();
    expect(jevBodies.length).toBeGreaterThan(0);
    expect(out?.prependContext).toContain("Alpha memory about the gateway fix");
  });

  it("recalls an internal key when the switch is off", async () => {
    await load(false);
    const out = await fireRecall(INTERNAL_KEY);
    expect(recallSpy).toHaveBeenCalled();
    expect(jevBodies.length).toBeGreaterThan(0);
    expect(out?.prependContext).toContain("Alpha memory about the gateway fix");
  });
});
