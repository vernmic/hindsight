import { describe, expect, it, vi } from "vitest";
import {
  parseRememberRequest,
  registerRememberTrigger,
  rememberEnabled,
  type RememberTarget,
} from "./remember-trigger.js";

describe("parseRememberRequest", () => {
  it.each([
    [
      "remember that the staging DB is read-only on Fridays",
      "the staging DB is read-only on Fridays",
    ],
    [
      "Please remember: production restarts go through the schtasks task",
      "production restarts go through the schtasks task",
    ],
    [
      "Fizban, remember the trading desk owns the Jev decisions",
      "the trading desk owns the Jev decisions",
    ],
    [
      "@vms_oc_bot remember this - deepseek-flash is the pass model",
      "deepseek-flash is the pass model",
    ],
    ["don't forget to rotate the cache-trace file weekly", "to rotate the cache-trace file weekly"],
    [
      "Remember to always use pwsh 7 for the kit scripts",
      "to always use pwsh 7 for the kit scripts",
    ],
    [
      "Claude here, smoke test 5. Remember that the OC2 smoke passed the gate check.",
      "the OC2 smoke passed the gate check.",
    ],
    [
      "Looks good.\nPlease remember: enrich runs only on desk chats\n\nNow check the build",
      "enrich runs only on desk chats",
    ],
  ])("saves %j", (text, expected) => {
    expect(parseRememberRequest(text)).toBe(expected);
  });

  it.each([
    "do you remember the history guard switch?",
    "we remember that differently",
    "I remember that the build took 14 minutes",
    "remember when we moved Hindsight to ai-server?",
    "remember how that worked",
    "remember this",
    "what did we decide yesterday",
    "can you remember the port",
    "The build is done. Do you remember the port?",
    "Earlier we said I remember that build",
    "",
  ])("ignores %j", (text) => {
    expect(parseRememberRequest(text)).toBeNull();
  });
});

function harness(options?: { fail?: unknown }) {
  const handlers: Array<(event: any, ctx?: any) => unknown> = [];
  const retain = vi.fn(async () => {
    if (options?.fail) throw options.fail;
  });
  const target: RememberTarget = {
    bankId: "main",
    documentBase: "openclaw:agent:main:t",
    baseTags: ["desk"],
    metadata: { source: "openclaw", session_key: "agent:main:t" },
    retain,
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const resolveTarget = vi.fn(async () => target);
  registerRememberTrigger({
    on: (_name, handler) => handlers.push(handler),
    getOptions: () => undefined,
    cleanText: (t) => t.replace(/^\[env\] /, ""),
    resolveTarget,
    log,
  });
  const fire = (text: string, sessionKey = "agent:main:t") =>
    handlers[0]({ currentUserMessage: text }, { sessionKey }) as Promise<
      { prependContext: string } | undefined
    >;
  return { fire, retain, resolveTarget, log };
}

describe("registerRememberTrigger (wired before_prompt_build path)", () => {
  it("is on by default", () => {
    expect(rememberEnabled(undefined)).toBe(true);
    expect(rememberEnabled({ enabled: false })).toBe(false);
  });

  it("saves at once, tagged, on a document keyed by session and text, and tells the agent", async () => {
    const h = harness();
    const out = await h.fire("[env] remember that the inbox waiter must be re-armed");
    expect(h.retain).toHaveBeenCalledTimes(1);
    const [req] = h.retain.mock.calls[0] as unknown as [any];
    expect(req.content).toBe("the inbox waiter must be re-armed");
    expect(req.documentId).toMatch(/^openclaw:agent:main:t:remember:[0-9a-f]{16}$/);
    expect(req.tags).toEqual(["desk", "remember"]);
    expect(req.metadata.retention_scope).toBe("remember");
    expect(out?.prependContext).toContain("<hindsight_saved>");
    expect(out?.prependContext).toContain("For information");
    expect(out?.prependContext).toContain("bank main");
  });

  it("a prompt rebuild in the same run repeats the note without saving again", async () => {
    const h = harness();
    const first = await h.fire("remember that the gateway port is 18789");
    const second = await h.fire("remember that the gateway port is 18789");
    expect(h.retain).toHaveBeenCalledTimes(1);
    expect(second?.prependContext).toBe(first?.prependContext);
  });

  it("ordinary messages, heartbeats and cron turns do nothing", async () => {
    const h = harness();
    expect(await h.fire("what is the gateway port")).toBeUndefined();
    expect(await h.fire("remember that x is y and z", "agent:main:heartbeat:1")).toBeUndefined();
    expect(await h.fire("remember that x is y and z", "agent:main:cron:job")).toBeUndefined();
    expect(h.retain).not.toHaveBeenCalled();
    expect(h.resolveTarget).not.toHaveBeenCalled();
  });

  it("a failed save says so instead of claiming it was saved", async () => {
    const h = harness({ fail: new Error("503") });
    const out = await h.fire("remember that the backup runs at 02:00");
    expect(out?.prependContext).toContain("could not be saved");
    expect(out?.prependContext).not.toContain("was saved to long-term memory");
    expect(h.log.warn).toHaveBeenCalled();
  });
});
