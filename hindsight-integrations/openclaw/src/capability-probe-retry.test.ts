/**
 * The capability probe must survive a connect-time blip. It used to give up on
 * the first failed `/version` request, so a gateway that started while the API
 * (or an ssh tunnel in front of it) was not serving `/version` yet retained
 * with per-turn document ids until the next restart. Found on openclaw2
 * 2026-11-30: "API at http://127.0.0.1:18889 reports version \"unknown\"" while
 * the same endpoint answered `/version` normally seconds later.
 *
 * A 5xx, a timeout or a network error is retried; a 4xx is the server answering.
 * One guarded re-probe then runs after the first delivered retain, so an API
 * that was merely slow to come up recovers without a restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { HindsightClient } from "@vectorize-io/hindsight-client";
import plugin, {
  buildRetainRequest,
  fetchHindsightApiCapabilities,
  flushRetainQueue,
  isAppendModeSupported,
} from "./index.js";
import { RetainQueue } from "./retain-queue.js";
import type { MoltbotPluginAPI, PluginHookAgentContext, ServiceConfig } from "./types.js";

const API_URL = "https://hindsight.test";
const VERSION_BODY = {
  api_version: "1.2.3",
  features: { store_document_text: true },
};

let originalFetch: typeof globalThis.fetch;
let tempDir: string;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  tempDir = mkdtempSync(join(tmpdir(), "hindsight-probe-"));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
  rmSync(tempDir, { recursive: true, force: true });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status: number): Response {
  return new Response("error", { status });
}

function timeoutError(): Error {
  const error = new Error("The operation was aborted due to timeout");
  error.name = "TimeoutError";
  return error;
}

describe("capability probe retry", () => {
  it("retries a 5xx twice and publishes the capabilities from the third attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(errorResponse(500))
      .mockResolvedValueOnce(jsonResponse(200, VERSION_BODY));
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => undefined);

    const probe = await fetchHindsightApiCapabilities(API_URL, null, undefined, 3, sleep);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[250], [500]]);
    expect(probe.failure).toBeUndefined();
    expect(probe.capabilities).toEqual({ version: "1.2.3", storeDocumentText: true });
  });

  it("retries a timeout and recovers", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce(jsonResponse(200, VERSION_BODY));
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => undefined);

    const probe = await fetchHindsightApiCapabilities(API_URL, null, undefined, 3, sleep);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(probe.capabilities?.version).toBe("1.2.3");
  });

  it("does not retry a 4xx, because the server has answered", async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(404));
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => undefined);

    const probe = await fetchHindsightApiCapabilities(API_URL, null, undefined, 3, sleep);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(probe.capabilities).toBeNull();
    expect(probe.failure).toBe("HTTP 404");
  });

  it("stops at once when the start was already aborted", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => undefined);
    const controller = new AbortController();
    controller.abort();

    const probe = await fetchHindsightApiCapabilities(
      API_URL,
      null,
      controller.signal,
      3,
      sleep
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(probe.capabilities).toBeNull();
    expect(probe.failure).toBe("aborted");
  });
});

interface Harness {
  api: MoltbotPluginAPI;
  service: () => ServiceConfig;
  agentEnd: () => (event: unknown, ctx?: PluginHookAgentContext) => Promise<void>;
  warnLines: string[];
}

function conversation(text: string, session: string) {
  return {
    event: {
      success: true,
      messages: [
        { role: "user", content: text },
        { role: "assistant", content: "Noted." },
      ],
    },
    ctx: {
      agentId: "main",
      sessionKey: `agent:main:discord:direct:${session}`,
      messageProvider: "discord",
      channelId: `direct:${session}`,
      senderId: "user:integration",
    } as PluginHookAgentContext,
  };
}

function makeApi(extraConfig: Record<string, unknown> = {}): Harness {
  let service: ServiceConfig | undefined;
  let agentEndHandler:
    | ((event: unknown, ctx?: PluginHookAgentContext) => void | Promise<void>)
    | undefined;
  const warnLines: string[] = [];
  const api = {
    config: {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              hindsightApiUrl: API_URL,
              retainQueuePath: join(tempDir, "queue.jsonl"),
              retainQueueFlushIntervalMs: 3_600_000,
              dynamicBankId: false,
              bankId: "probe-bank",
              autoRecall: false,
              autoRetain: true,
              ...extraConfig,
            },
          },
        },
      },
    },
    registerService(config: ServiceConfig) {
      service = config;
    },
    on(event: string, handler: typeof agentEndHandler) {
      if (event === "agent_end") agentEndHandler = handler;
    },
    logger: {
      info: () => undefined,
      warn: (msg: string) => warnLines.push(String(msg)),
      error: () => undefined,
    },
  } as unknown as MoltbotPluginAPI;
  plugin(api);
  return {
    api,
    service: () => {
      if (!service) throw new Error("service was never registered");
      return service;
    },
    agentEnd: () => {
      if (!agentEndHandler) throw new Error("agent_end was never registered");
      return async (event, ctx) => {
        await agentEndHandler?.(event, ctx);
      };
    },
    warnLines,
  };
}

describe("capability probe during service.start", () => {
  it("keeps the conservative fallback and names the probe failure", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return jsonResponse(200, { status: "ok" });
      if (url.endsWith("/version")) return errorResponse(503);
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = makeApi();

    await harness.service().start();
    await (globalThis as any).__hindsightClient.waitForReady();
    try {
      expect(isAppendModeSupported()).toBe(false);
      const warning = harness.warnLines.find((line) => line.includes("reports version"));
      expect(warning).toBeDefined();
      expect(warning).toContain("(probe failed: HTTP 503)");
    } finally {
      await harness.service().stop();
    }
  }, 20_000);

  it("re-probes append once after the first delivered retain", async () => {
    let versionRequests = 0;
    // The API is not serving /version while the gateway starts, then comes up.
    let serving = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return jsonResponse(200, { status: "ok" });
      if (url.endsWith("/version")) {
        versionRequests += 1;
        return serving ? jsonResponse(200, VERSION_BODY) : errorResponse(503);
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = makeApi();

    await harness.service().start();
    await (globalThis as any).__hindsightClient.waitForReady();
    try {
      expect(isAppendModeSupported()).toBe(false);
      const probeRequestsWhileDown = versionRequests;
      expect(probeRequestsWhileDown).toBeGreaterThanOrEqual(3);

      serving = true;
      const queue = new RetainQueue({ filePath: join(tempDir, "retains.jsonl") });
      queue.enqueue(
        "probe-bank",
        buildRetainRequest("remember this", 1, {}, {}, Date.now(), { turnIndex: 1 })
      );
      const retain = vi.fn(async () => ({}));
      await flushRetainQueue(queue, { retain } as unknown as HindsightClient, "supported");

      expect(retain).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(isAppendModeSupported()).toBe(true));
      // The flush re-probed: the earlier failure does not pin append off until restart.
      expect(versionRequests).toBeGreaterThan(probeRequestsWhileDown);
      // ...and it is a one-shot, not a polling loop.
      const afterRecovery = versionRequests;
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(versionRequests).toBe(afterRecovery);
    } finally {
      await harness.service().stop();
    }
  }, 20_000);

  it("re-probes append once after a direct retain, with nothing ever queued", async () => {
    let versionRequests = 0;
    let serving = false;
    const retainBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url.endsWith("/health")) return jsonResponse(200, { status: "ok" });
      if (request.url.endsWith("/version")) {
        versionRequests += 1;
        return serving ? jsonResponse(200, VERSION_BODY) : errorResponse(503);
      }
      if (request.method === "POST" && request.url.includes("/memories")) {
        retainBodies.push(JSON.parse(await request.clone().text()) as Record<string, unknown>);
        return jsonResponse(200, { success: true, items_count: 1, async: true });
      }
      throw new Error(`unexpected request: ${request.method} ${request.url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const harness = makeApi();

    await harness.service().start();
    await (globalThis as any).__hindsightClient.waitForReady();
    try {
      expect(isAppendModeSupported()).toBe(false);
      // start() also runs a background health recheck after init (see start()),
      // which probes /version three more times. Let it finish while the API is
      // still down, so only an explicit recovery can flip append afterwards.
      await vi.waitFor(() => expect(versionRequests).toBeGreaterThanOrEqual(6), {
        timeout: 5_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const probeRequestsWhileDown = versionRequests;
      expect(probeRequestsWhileDown).toBeGreaterThanOrEqual(3);

      // /health passed and only /version blipped, so the turn retains directly and
      // the queue stays empty - the flush's earlier hook would never run here.
      serving = true;
      const { event, ctx } = conversation("Remember this on a direct retain.", "direct");
      await harness.agentEnd()(event, ctx);

      expect(retainBodies).toHaveLength(1);
      await vi.waitFor(() => expect(isAppendModeSupported()).toBe(true));
      expect(versionRequests).toBeGreaterThan(probeRequestsWhileDown);
    } finally {
      await harness.service().stop();
    }
  }, 20_000);
});
