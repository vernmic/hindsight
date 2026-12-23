import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  buildBackfillPlan,
  readGatewaySessions,
  loadPluginConfigFromOpenClawRoot,
  stableDocumentId,
} from "./backfill-lib.js";
import { deriveBankId, resolveAndCacheIdentity } from "./index.js";
import type { PluginConfig } from "./types.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-openclaw-backfill-"));
  tempDirs.push(dir);
  return dir;
}

function writeOpenClawConfig(root: string, config: Record<string, unknown>) {
  writeFileSync(join(root, "openclaw.json"), JSON.stringify(config, null, 2));
}

function writeSession(
  root: string,
  agentId: string,
  fileName: string,
  lines: unknown[],
  archive = false
) {
  const dir = archive
    ? join(root, "agents", agentId, "sessions-archive-from-migration_backup")
    : join(root, "agents", agentId, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("backfill planning", () => {
  it("mirrors plugin bank routing from config by default", () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, {
      plugins: {
        entries: {
          "hindsight-openclaw": {
            config: {
              dynamicBankId: true,
              dynamicBankGranularity: ["agent", "provider", "channel"],
            },
          },
        },
      },
    });
    writeSession(root, "proj-run", "one.jsonl", [
      { type: "session", id: "session-1", sessionKey: "agent:proj-run:discord:channel:123" },
      { type: "message", message: { role: "user", content: "hello" } },
      { type: "message", message: { role: "assistant", content: "world" } },
    ]);

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: true,
      bankStrategy: "mirror-config",
    });

    expect(result.discoveredSessions).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].bankId).toBe("proj-run::discord::channel%3A123");
    expect(result.entries[0].documentId).toBe(
      stableDocumentId(
        {
          filePath: result.entries[0].filePath,
          agentId: "proj-run",
          sessionId: "session-1",
          sessionKey: "agent:proj-run:discord:channel:123",
          messages: [],
        },
        result.entries[0].bankId
      )
    );
  });

  it("supports migration overrides for agent-only banks", () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, { plugins: { entries: { "hindsight-openclaw": { config: {} } } } });
    writeSession(root, "proj-debug", "two.jsonl", [
      { type: "session", id: "session-2", sessionKey: "agent:proj-debug:discord:group:abc" },
      { type: "message", message: { role: "user", content: "hello" } },
      { type: "message", message: { role: "assistant", content: "world" } },
    ]);

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: true,
      bankStrategy: "agent",
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].bankId).toBe("proj-debug");
  });

  it("can exclude archive sessions", () => {
    const root = makeTempRoot();
    writeOpenClawConfig(root, { plugins: { entries: { "hindsight-openclaw": { config: {} } } } });
    writeSession(root, "main", "live.jsonl", [
      { type: "session", id: "live" },
      { type: "message", message: { role: "user", content: "live" } },
      { type: "message", message: { role: "assistant", content: "reply" } },
    ]);
    writeSession(
      root,
      "main",
      "archive.jsonl",
      [
        { type: "session", id: "archive" },
        { type: "message", message: { role: "user", content: "archived" } },
        { type: "message", message: { role: "assistant", content: "reply" } },
      ],
      true
    );

    const config = loadPluginConfigFromOpenClawRoot(root);
    const result = buildBackfillPlan(config, {
      openclawRoot: root,
      includeArchive: false,
      // These files carry no session key, so mirror-config would skip them.
      bankStrategy: "agent",
    });

    expect(result.discoveredSessions).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].sessionId).toBe("live");
  });

  it("reads sessions from the Gateway in order across pages (#5569)", async () => {
    // A stand-in Gateway: two sessions, the first one's history split over two
    // newest-first pages, as chat.history returns it.
    const calls: Array<[string, Record<string, unknown>]> = [];
    const gateway = async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "sessions.list") {
        return {
          sessions: [
            { key: "agent:main:telegram:direct:42", agentId: "main", sessionId: "s1" },
            { key: "agent:other:main", agentId: "other", sessionId: "s2" },
          ],
          hasMore: false,
        };
      }
      if (params.offset === 0) {
        return {
          messages: [{ role: "assistant", content: "Porto, noted.", __openclaw: { seq: 2 } }],
          hasMore: true,
          nextOffset: 1,
        };
      }
      return {
        messages: [{ role: "user", content: "My favourite city is Porto", __openclaw: { seq: 1 } }],
        hasMore: false,
      };
    };

    const sessions = await readGatewaySessions(gateway, new Set(["main"]));

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ agentId: "main", sessionId: "s1" });
    expect(sessions[0].messages.map((m) => m.content)).toEqual([
      "My favourite city is Porto",
      "Porto, noted.",
    ]);
    // The unselected agent's history is never fetched.
    expect(calls.filter(([m]) => m === "chat.history")).toHaveLength(2);

    const plan = buildBackfillPlan(
      { dynamicBankId: true, retainRoles: ["user", "assistant"] },
      { openclawRoot: "/nowhere", includeArchive: true, bankStrategy: "agent" },
      sessions
    );
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0].transcript).toContain("My favourite city is Porto");
  });

  it("skips the sessions live saving skips (#5569)", () => {
    const session = (key: string) => ({
      filePath: `gateway:${key}`,
      agentId: "main",
      sessionId: key,
      sessionKey: key,
      messages: [
        { role: "user" as const, content: "hello" },
        { role: "assistant" as const, content: "world" },
      ],
    });
    const sessions = [
      session("agent:main:cron:nightly"),
      session("agent:main:heartbeat:1"),
      // R36.3: subagent sessions are ordinary sessions, so the plan keeps them.
      session("agent:main:subagent:abc"),
      session("agent:main:secret:1"),
      session("agent:main:telegram:direct:42"),
    ];
    const opts = { openclawRoot: "/nowhere", includeArchive: true, bankStrategy: "agent" as const };
    const base = { retainRoles: ["user", "assistant"] as Array<"user" | "assistant"> };

    const plan = buildBackfillPlan(
      { ...base, ignoreSessionPatterns: ["agent:main:secret:*"] },
      opts,
      sessions
    );
    expect(plan.entries.map((e) => e.sessionId)).toEqual([
      "agent:main:subagent:abc",
      "agent:main:telegram:direct:42",
    ]);
    expect(plan.skippedFiltered).toBe(3);

    const optedIn = buildBackfillPlan({ ...base, skipOperationalSessions: false }, opts, sessions);
    expect(optedIn.entries).toHaveLength(5);

    // Live saving never retains a stateless session either.
    const stateless = buildBackfillPlan(
      { ...base, statelessSessionPatterns: ["agent:main:telegram:**"] },
      opts,
      sessions
    );
    expect(stateless.entries.map((e) => e.sessionId)).toEqual([
      "agent:main:subagent:abc",
      "agent:main:secret:1",
    ]);
    expect(stateless.skippedFiltered).toBe(3);
  });

  it("agrees with the live rule on a subagent session (R36.3, trap 8)", () => {
    const live = (key: string) =>
      resolveAndCacheIdentity({
        sessionKey: key,
        ctx: {
          agentId: "main",
          sessionKey: key,
          messageProvider: "telegram",
          channelId: "direct:u1",
          senderId: "u1",
        },
        pluginConfig: { retainRoles: ["user", "assistant"] },
      }).skipReason;
    const session = (key: string, id: string) => ({
      filePath: `gateway:${id}`,
      agentId: "main",
      sessionId: id,
      sessionKey: key,
      messages: [
        { role: "user" as const, content: "The subagent verified the deployment dependencies." },
        { role: "assistant" as const, content: "All dependencies match." },
      ],
    });
    const opts = { openclawRoot: "/nowhere", includeArchive: true, bankStrategy: "agent" as const };
    const subagent = "agent:main:subagent:agree-1";
    const cron = "agent:main:cron:agree-2";
    expect(live(subagent)).toBeUndefined();
    expect(live(cron)?.kind).toBe("final");
    const plan = buildBackfillPlan({ retainRoles: ["user", "assistant"] }, opts, [
      session(subagent, "subagent-agree"),
      session(cron, "cron-agree"),
    ]);
    expect(plan.entries.map((e) => e.sessionId)).toEqual(["subagent-agree"]);
    expect(plan.skippedFiltered).toBe(1);
  });

  describe("puts each session in the bank live saving uses (#6892)", () => {
    // User turns as chat.history returns them: a chat.send turn records the
    // client it came from; a CLI `openclaw agent` run records none.
    const chatSendTurn = (client: string | undefined, seq: number) => ({
      role: "user",
      content: `question ${seq}`,
      provenance: client ? { kind: "external_user" } : null,
      __openclaw: {
        seq,
        senderId: "gateway-owner",
        ...(client ? { transport: { clients: [{ id: client, mode: "cli" }] } } : {}),
      },
    });
    const histories: Record<string, unknown[]> = {
      "agent:main:dashboard:from-cli": [chatSendTurn("cli", 1), chatSendTurn("cli", 3)],
      "agent:main:dashboard:from-ui": [chatSendTurn("openclaw-control-ui", 1)],
      "agent:main:sweep1": [chatSendTurn(undefined, 1)],
      "agent:main:telegram:direct:42": [chatSendTurn(undefined, 1)],
      "agent:main:telegram:group:-100": [chatSendTurn(undefined, 1)],
    };
    const gateway = async (method: string, params: Record<string, unknown>) => {
      if (method === "sessions.list") {
        return {
          sessions: Object.keys(histories).map((key) => ({ key, agentId: "main", sessionId: key })),
        };
      }
      const turns = histories[params.sessionKey as string] as Array<{
        __openclaw: { seq: number };
      }>;
      return {
        messages: turns.flatMap((turn) => [
          turn,
          { role: "assistant", content: "noted", __openclaw: { seq: turn.__openclaw.seq + 1 } },
        ]),
      };
    };
    const opts = {
      openclawRoot: "/nowhere",
      includeArchive: true,
      bankStrategy: "mirror-config" as const,
    };
    const base: PluginConfig = { dynamicBankId: true, retainRoles: ["user", "assistant"] };

    it("names the user, and skips what live saving skips, with the default granularity", async () => {
      const sessions = await readGatewaySessions(gateway);
      const plan = buildBackfillPlan(base, opts, sessions);

      expect(Object.fromEntries(plan.entries.map((e) => [e.sessionId, e.bankId]))).toEqual({
        // The live hooks see a chat.send turn as provider "webchat", sender = client id.
        "agent:main:dashboard:from-cli": "main::dashboard::cli",
        // The Control UI passes no sender, so live saving falls back to the agent.
        "agent:main:dashboard:from-ui": "main::dashboard::agent-user%3Amain",
        // A direct chat names its user in the session key.
        "agent:main:telegram:direct:42": "main::direct%3A42::42",
      });
      expect(plan.entries.map((e) => e.bankId).join()).not.toContain("anonymous");
      expect(Object.fromEntries(plan.skippedNoBank.map((s) => [s.sessionId, s.reason]))).toEqual({
        // Live saving skips CLI runs: they have no provider.
        "agent:main:sweep1": "missing stable message provider",
        // A group has many senders and history doesn't say which turn was whose.
        "agent:main:telegram:group:-100": expect.stringContaining("--bank-strategy agent"),
      });
    });

    it("matches the bank the live hooks derive for the same turn", async () => {
      const [session] = (await readGatewaySessions(gateway)).filter(
        (s) => s.sessionKey === "agent:main:dashboard:from-cli"
      );
      const live = resolveAndCacheIdentity({
        sessionKey: session.sessionKey,
        ctx: {
          agentId: "main",
          sessionKey: session.sessionKey,
          messageProvider: "webchat",
          channelId: "webchat",
          senderId: "cli",
        },
        pluginConfig: base,
      });
      expect(live.skipReason).toBeUndefined();
      const plan = buildBackfillPlan(base, opts, [session]);
      expect(plan.entries[0].bankId).toBe(deriveBankId(live.resolvedCtx, base));
    });

    it("imports every session that has a provider when the bank does not depend on the user", async () => {
      const sessions = await readGatewaySessions(gateway);
      const plan = buildBackfillPlan(
        { ...base, dynamicBankGranularity: ["agent", "channel"] },
        opts,
        sessions
      );
      expect(plan.entries.map((e) => e.bankId).sort()).toEqual([
        "main::dashboard",
        "main::dashboard",
        "main::direct%3A42",
        "main::group%3A-100",
      ]);
      expect(plan.skippedNoBank.map((s) => s.sessionId)).toEqual(["agent:main:sweep1"]);
    });

    it("skips sessions from an excluded provider", async () => {
      const sessions = await readGatewaySessions(gateway);
      const plan = buildBackfillPlan({ ...base, excludeProviders: ["webchat"] }, opts, sessions);
      expect(plan.entries.map((e) => e.sessionId)).toEqual(["agent:main:telegram:direct:42"]);
      expect(plan.skippedNoBank.map((s) => s.reason)).toContain("excluded provider webchat");
    });
  });

  it("leaves out plugin steering messages (#6918)", () => {
    // Gateway history keeps OpenClaw's message metadata.
    const advisor = {
      role: "user" as const,
      content: "ADVISOR: stop retrying",
      __openclaw: { pluginSteering: { pluginId: "advisor" } },
    };
    const plan = buildBackfillPlan(
      { retainRoles: ["user", "assistant"] },
      { openclawRoot: "/nowhere", includeArchive: true, bankStrategy: "agent" },
      [
        {
          filePath: "gateway:s1",
          agentId: "main",
          sessionId: "s1",
          sessionKey: "agent:main:telegram:direct:42",
          messages: [
            { role: "user", content: "My favourite city is Porto" },
            advisor,
            { role: "assistant", content: "Porto, noted." },
          ],
        },
      ]
    );
    expect(plan.entries[0].transcript).toContain("My favourite city is Porto");
    expect(plan.entries[0].transcript).not.toContain("ADVISOR");
  });

  it("leaves out tool discovery and Hindsight's own tool results (#6893)", () => {
    const call = (id: string, name: string, args: Record<string, unknown>) => ({
      type: "toolCall",
      id,
      name,
      arguments: args,
    });
    const result = (id: string, text: string) => ({
      role: "toolResult",
      toolCallId: id,
      content: [{ type: "text", text }],
    });
    const plan = buildBackfillPlan(
      { retainRoles: ["user", "assistant"] },
      { openclawRoot: "/nowhere", includeArchive: true, bankStrategy: "agent" },
      [
        {
          filePath: "gateway:s1",
          agentId: "main",
          sessionId: "s1",
          sessionKey: "agent:main:telegram:direct:42",
          messages: [
            { role: "user", content: "Find a climbing gym and remember it" },
            {
              role: "assistant",
              content: [
                call("d1", "exec", { code: 'return await catalog.search("memory");' }),
                call("d4", "exec", { code: 'return await hindsight_recall({ query: "gym" });' }),
                call("d7", "hindsight_recall", { query: "gym" }),
                call("k1", "exec", { code: 'return await web_search({ query: "climbing gym" });' }),
              ],
            },
            result("d1", '["hindsight_reflect"]'),
            result("d4", "User climbs at Boulder Barn"),
            result("d7", "User climbs at Boulder Barn"),
            result("k1", "Boulder Barn, open 7-22"),
            { role: "assistant", content: [{ type: "text", text: "Boulder Barn is open 7-22." }] },
          ],
        },
      ]
    );
    const transcript = plan.entries[0].transcript;
    expect(transcript).toContain("Find a climbing gym and remember it");
    expect(transcript).toContain("climbing gym");
    expect(transcript).toContain("Boulder Barn, open 7-22");
    expect(transcript).not.toContain("hindsight_recall");
    expect(transcript).not.toContain("hindsight_reflect");
    expect(transcript).not.toContain("catalog.search");
    expect(transcript).not.toContain("User climbs at Boulder Barn");
  });
});
