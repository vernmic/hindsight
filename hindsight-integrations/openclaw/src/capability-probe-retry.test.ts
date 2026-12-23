import { afterEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  trackRetain: vi.fn(),
}));

vi.mock("./logger.js", () => ({
  ...logger,
  configureLogger: vi.fn(),
  setApiLogger: vi.fn(),
  stopLogger: vi.fn(),
}));

import { detectAppendCapability, fetchHindsightApiCapabilities } from "./index.js";

const okBody = { api_version: "1.2.3", features: { store_document_text: true } };

function okResponse() {
  return new Response(JSON.stringify(okBody), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function statusResponse(status: number) {
  return new Response("error", { status });
}

function timeoutError() {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

afterEach(() => {
  vi.unstubAllGlobals();
  logger.warn.mockClear();
  logger.debug.mockClear();
});

describe("capability probe retry", () => {
  it("retries a 5xx twice and publishes the capabilities from the third attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(statusResponse(503))
      .mockResolvedValueOnce(statusResponse(500))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);

    const probe = await fetchHindsightApiCapabilities("http://api.test", null, undefined, 3);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(probe.failure).toBeUndefined();
    expect(probe.capabilities).toEqual({ version: "1.2.3", storeDocumentText: true });
  }, 10_000);

  it("retries a timeout and recovers", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);

    const probe = await fetchHindsightApiCapabilities("http://api.test", null, undefined, 3);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(probe.capabilities?.version).toBe("1.2.3");
  }, 10_000);

  it("does not retry a 4xx and reports the status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(statusResponse(404));
    vi.stubGlobal("fetch", fetchMock);

    const probe = await fetchHindsightApiCapabilities("http://api.test", null, undefined, 3);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probe.capabilities).toBeNull();
    expect(probe.failure).toBe("HTTP 404");
  });

  it("names the probe failure when the API never answered", async () => {
    const fetchMock = vi.fn().mockResolvedValue(statusResponse(500));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await detectAppendCapability(
      "http://api.test",
      null,
      () => true,
      controller.signal,
      3
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain("did not answer /version (HTTP 500)");
  }, 10_000);
});
