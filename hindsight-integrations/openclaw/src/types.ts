import type { PassProvider } from "./pass-provider.js";
import type { MemoryProviderRuntime } from "./memory-provider.js";
// Moltbot plugin API types (minimal subset needed for this plugin)

import type { MinScores } from "@vectorize-io/hindsight-client";

export interface PluginPromptHookResult {
  prependContext?: string;
  prependSystemContext?: string;
  appendSystemContext?: string;
}

export interface MoltbotPluginAPI {
  runtime?: { state?: { resolveStateDir?: () => string } };
  config: MoltbotConfig;
  registerService(config: ServiceConfig): void;
  // Optional: hosts without context-engine support omit it (registration is skipped).
  registerContextEngine?: (id: string, factory: () => unknown) => void;
  // OpenClaw hook handler signature: (event, ctx?) where ctx contains channel/sender info
  on(
    event: string,
    handler: (event: any, ctx?: any) => void | Promise<void | PluginPromptHookResult>,
    // How long the host waits for this handler. Operator overrides in
    // `plugins.entries.<id>.hooks.timeouts` still win over this value.
    opts?: { timeoutMs?: number }
  ): void;
  // OpenClaw >= 2026.10: the memory-slot owner's native read runtime. Absent on older hosts.
  registerMemoryCapability?(capability: {
    providerRuntime: MemoryProviderRuntime;
    /** Agent tools Active Memory's deep-recall turn may call (OpenClaw 2026.11+). */
    recallToolNames?: readonly string[];
  }): void;
  // Agent tools. A factory runs per agent run and may return null to offer none.
  registerTool?(
    factory: (ctx: PluginToolContext) => PluginTool[] | null,
    /** promptGuidance: system-prompt text the host shows only while one of the tools is callable. */
    opts?: { names?: string[]; promptGuidance?: string }
  ): void;
  // OpenClaw framework logger — handles coloring/formatting consistently across plugins
  logger: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

/** The run an agent tool is created for (subset of OpenClaw's OpenClawPluginToolContext). */
export interface PluginToolContext {
  agentId?: string;
  sessionKey?: string;
  workspaceDir?: string;
  /** Trusted sender id from the inbound message (set by the runtime, not by tool arguments). */
  requesterSenderId?: string;
  /** Surface the run was dispatched on ("webchat", "telegram"); Control UI keys carry none. */
  messageChannel?: string;
  /** Host run id of the turn that builds this tool. Correlation only. */
  runId?: string;
}

export interface PluginToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
}

export interface PluginTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<PluginToolResult>;
}

export interface MoltbotConfig {
  agents?: {
    defaults?: {
      models?: {
        [modelName: string]: {
          alias?: string;
        };
      };
    };
  };
  plugins?: {
    entries?: {
      [pluginId: string]: {
        enabled?: boolean;
        config?: PluginConfig;
      };
    };
  };
}

export interface PluginHookAgentContext {
  agentId?: string;
  sessionKey?: string;
  /** Kept across `/new` and `/reset`; only the transcript's reset window changes. */
  sessionId?: string;
  workspaceDir?: string;
  messageProvider?: string;
  channelId?: string;
  senderId?: string;
  /** Host run id; keys a durable legacy capture so a replayed agent_end is a no-op. */
  runId?: string;
  /** session_end only, OpenClaw >= 2026.10.1. Absent on older hosts. */
  endedTranscript?: PluginHookEndedTranscript;
}

/** OpenClaw's bounded reader for the transcript of a session that just ended. */
export type PluginHookEndedTranscript =
  | { available: false; reason: string }
  | {
      available: true;
      readTail(options: {
        maxMessages: number;
        maxBytes: number;
      }): Promise<{ messages: readonly unknown[]; totalMessages: number; truncated: boolean }>;
    };

/** Async enrichment sidecar (port of workspace/skills/astinus/enrich.py). Default off. */
export type EnrichSidecarOptions = {
  /** Default ON (2026-12-22). */
  enabled?: boolean;
  maxAgeHours?: number;
  topicsCap?: number;
  banks?: Array<{ bank: string; cap: number }>;
  timeoutMs?: number;
  /** Trigger rules (feature register L6; enrich-trigger.ts). */
  debounceMs?: number;
  maxConcurrent?: number;
  deltaTurns?: number;
  deskOnly?: boolean;
};

export interface PluginConfig {
  enrichSidecar?: EnrichSidecarOptions;
  /** Pressure pause (L11): recall, inject drain and enrich pause near the context limit. Default ON. */
  pressurePause?: import("./pressure-pause.js").PressurePauseOptions;
  /** Sidecar-written query derivations per ledger topic (12-20 Q4), read by recall. Default ON. */
  topicDerivations?: import("./topic-derivations.js").TopicDerivationsOptions;
  /**
   * Mission for the Reflect operation. Stamped onto the bank's `reflect_mission`
   * field via createBank() on first use. Has no effect on retain or recall.
   * Leave unset (or empty) to manage missions out-of-band via the API.
   */
  bankMission?: string;
  /**
   * Mission for the Retain operation. Steers what gets extracted as facts.
   * Stamped onto the bank's `retain_mission` field on first use.
   */
  retainMission?: string;
  /**
   * Mission for observation consolidation. Stamped onto the bank's
   * `observations_mission` field on first use.
   */
  observationsMission?: string;
  /**
   * Fact extraction mode stamped onto dynamic/static banks on first use.
   * Leave unset to keep the Hindsight server default for new banks.
   */
  retainExtractionMode?: "concise" | "verbose" | "custom" | "verbatim" | "chunks";
  /** Toggle observation consolidation for new banks. */
  enableObservations?: boolean;
  /** Toggle automatic consolidation scheduling for new banks. */
  enableAutoConsolidation?: boolean;
  /** Reflect disposition traits (1–5) stamped on first bank use. */
  dispositionSkepticism?: number;
  dispositionLiteralism?: number;
  dispositionEmpathy?: number;
  /**
   * Controlled vocabulary for entity labels. Either a list of attribute defs or
   * a `{ attributes: [...] }` object — passed through to PATCH /banks/{id}/config
   * as `entity_labels`. Other shapes are ignored (the server only accepts these two).
   */
  entityLabels?: unknown;
  embedPort?: number;
  // Deprecated and ignored: the agent_knowledge_* tools were removed. Kept so
  // existing configs that set it still pass the strict manifest schema.
  enableKnowledgeTools?: boolean;
  // Engine-view prompt capture (token-accounting P2): the pre-mark and post-mark view of
  // each turn's first model call, last two turns per session. Default: true (since 2026-12-22).
  promptCapture?: boolean;
  // Suit router: per-desk AGENTS.md/SOUL.md, tools.json and MODEL.md from a session-key
  // registry. Default on.
  suitRouter?: import("./suit-router.js").SuitRouterOptions;
  // Inject folder mailbox and heartbeat file, delivered into the next prompt. Default on.
  injectFolder?: import("./inject-folder.js").InjectFolderOptions;
  turnNote?: import("./turn-note.js").TurnNoteOptions;
  // Jev recall gate: judge a wider recall pool per memory and inject only the useful ones
  // (maybe none). Default on; inert without an OpenRouter credential. Keys include skipAbove
  // (query skip at averaged p(skip) >= 0.7), turnBudgetMs (one 4000 ms Jev budget per firing)
  // and shadowModel (typesafe/jev-1.13 judged in parallel, logged only; "" disables).
  jevRecallGate?: import("./jev-recall-gate.js").JevRecallGateOptions;
  // When auto-recall fires: "turn-and-reasoning" (default: a turn start, or new reasoning on a
  // rebuild) or "every-build" (every prompt build, the old behaviour).
  recallTrigger?: import("./jev-recall-query.js").RecallTrigger;
  // Extra Jev-recall candidate sources: wisdom (derived principles) and thin-subject probes. Default on.
  recallSources?: import("./recall-sources.js").RecallSourcesOptions;
  // Durable retains tagged with their ranges' ledger topics, each on its own document.
  // Default on (feature register L12).
  retainTopicTags?: import("./retain-topic-tags.js").RetainTopicTagsOptions;
  // "Remember ..." from the user is saved to Hindsight at once, outside the retain pipeline.
  // Default on.
  remember?: import("./remember-trigger.js").RememberOptions;
  daemonIdleTimeout?: number; // Seconds before daemon shuts down (0 = never)
  embedVersion?: string; // hindsight-embed version (default: "latest")
  embedPackagePath?: string; // Local path to hindsight package (e.g. '/path/to/hindsight')
  llmProvider?: string; // LLM provider (e.g. 'openai', 'anthropic', 'gemini', 'groq', 'ollama', 'openai-codex', 'claude-code')
  llmModel?: string; // LLM model (e.g. 'gpt-6-luna', 'claude-haiku-5-5')
  llmApiKey?: string; // LLM provider API key. Configure via SecretRef: openclaw config set ... --ref-source env --ref-id OPENAI_API_KEY
  llmBaseUrl?: string; // Optional base URL override for OpenAI-compatible providers (e.g. OpenRouter)
  apiPort?: number; // Port for openclaw profile daemon (default: 9077)
  hindsightApiUrl?: string; // External Hindsight API URL (skips local daemon when set)
  hindsightApiToken?: string; // API token for external Hindsight API. Configure via SecretRef.
  dynamicBankId?: boolean; // Enable per-channel memory banks (default: true)
  bankId?: string; // Static bank ID used when dynamicBankId is false.
  bankIdPrefix?: string; // Prefix for bank IDs (e.g. 'prod' -> 'prod-slack-C123')
  agentBankMap?: Record<string, string>; // Explicit agentId -> bankId routing, checked before static/dynamic derivation. Lets a group of agents share one named bank while others keep derived banks. Mapped names are used exactly as given (bankIdPrefix is not applied).
  retainTags?: string[]; // Tags applied to all retained documents after trimming and deduplication; auto-retain merges these with inline per-message retain-tag directives (e.g. ['source_system:openclaw', 'agent:agentname'])
  retainSource?: string; // Source written into retained document metadata (default: 'openclaw')
  retainContext?: string; // Interpretation guidance sent via the retain API context field. Defaults to built-in OpenClaw transcript/routing metadata guidance.
  excludeProviders?: string[]; // Message providers to exclude from recall/retain (e.g. ['telegram', 'discord'])
  autoRecall?: boolean; // Auto-recall memories on every prompt (default: true). Set to false when agent has its own recall tool.
  memoryMode?: "hybrid" | "context" | "tools"; // Same as Hermes's memory_mode. 'hybrid' (default): auto-recall plus the hindsight_retain/recall/reflect tools; 'context': auto-recall only, no tools; 'tools': tools only, no auto-recall.
  allowPageDelete?: boolean; // Offer hindsight_delete_page_node (default: false). It deletes a whole subtree and cannot be undone.
  // Deprecated: the old name of allowPageDelete, still read as its fallback. Remove in 2.x.
  allowKnowledgeDelete?: boolean;
  dynamicBankGranularity?: Array<"agent" | "provider" | "channel" | "user">; // Fields for bank ID derivation. Default: ['agent', 'channel', 'user']
  autoRetain?: boolean; // Default: true
  retainRoles?: Array<"user" | "assistant" | "system" | "tool">; // Roles to include in retained transcript. Default: ['user', 'assistant']
  retainFormat?: "json" | "text"; // Serialization format for retained conversation content. Default: 'json' (structured array of {role, content}); 'text' emits legacy '[role: x] ... [x:end]' markers.
  retainToolCalls?: boolean; // When true (default) and retainFormat='json', each message's content is an Anthropic-shaped array of typed blocks (text, tool_use, tool_result) including the agent's tool calls and their results. When false, content is a flat string with only text.
  recallBudget?: "low" | "mid" | "high"; // Recall effort. Default: 'mid'
  recallMaxTokens?: number; // Max tokens for recall response. Default: 1024
  recallTypes?: Array<"world" | "experience" | "observation">; // Memory types to recall. Default: ['observation'] — surfaces only the consolidated, deduplicated view (raw world/experience facts can drive the same answer multiple times when many memories say the same thing).
  preferObservations?: boolean; // When true, recall drops raw facts already consolidated into an observation while keeping unconsolidated ones. Pair with recallTypes including raw types to catch just-retained facts without duplicating consolidated content. Default: false.
  recallIncludeChunks?: boolean; // When true, hindsight_recall also returns the original text (chunk) each memory was extracted from, plus its document id. Auto-recall is unaffected. Default: false
  recallMinScores?: MinScores; // Optional per-stage score floors. Missing fields impose no floor; missing/null result scores pass.
  recallRoles?: Array<"user" | "assistant" | "system" | "tool">; // Roles to include when composing contextual recall query. Default: ['user', 'assistant']
  retainEveryNTurns?: number; // Retain every Nth turn (1 = every turn, default: 1). Values > 1 enable chunked retention.
  /** Durable engine-owned turns (commitTurn + owned-work retain). Default true (since 2026-12-22). */
  durableTurns?: boolean;
  /** turn_middle age in newer turns: pass cutoff and apply tail floor (default 6). */
  turnMiddleAgeTurns?: number;
  /** Ordered classification-pass providers; each apiKey via SecretRef (passProviders.*.apiKey). */
  passProviders?: PassProvider[];
  /** B4 retain queue scope; default skips heartbeat/cron/poll/status sessions. */
  retainScope?: { skipSessionPatterns?: string[]; allowSessionPatterns?: string[] };
  retainOverlapTurns?: number; // Extra prior turns included when chunked retention fires (default: 0). Window = retainEveryNTurns + retainOverlapTurns.
  recallTopK?: number; // Max number of memories to inject. Default: unlimited
  recallContextTurns?: number; // Number of user turns to include in recall query context. Default: 1 (latest only)
  recallTimeoutMs?: number; // Timeout for auto-recall in milliseconds. Default: 10000
  recallMaxQueryChars?: number; // Max chars for composed recall query. Default: 800
  recallPromptPreamble?: string; // Prompt preamble placed above recalled memories. Default: built-in guidance text.
  recallInjectionPosition?: "prepend" | "append" | "user"; // Where to inject recalled memories. 'user' = before user message (default, preserves system prompt cache), 'prepend' = start of system prompt, 'append' = end of system prompt.
  ignoreSessionPatterns?: string[]; // Session key glob patterns to skip entirely (no recall, no retain). E.g. ["agent:main:**", "agent:*:cron:**"]
  statelessSessionPatterns?: string[]; // Session key glob patterns for read-only sessions (recall allowed, retain skipped). E.g. ["agent:*:subagent:**"]
  skipStatelessSessions?: boolean; // When true (default), stateless sessions also skip recall. When false, they recall but never retain.
  retainQualityGate?: boolean; // When true (default since 2026-12-22), skip retain for low-signal turns via a regex classifier (retain-quality-gate.ts).
  skipOperationalSessions?: boolean; // When true (default), cron and heartbeat sessions (agent:<id>:(cron|heartbeat):...) skip recall and retain. When false, they are handled like any other session.
  skipInternalSessions?: boolean; // When true (default), host-internal sessions (agent:<id>:internal-session-effects:...) skip recall, Jev and enrich. Desk, DM and subagent sessions are unaffected.
  /** Derive isHeartbeat from the session key when the host does not send it. Default true (since 2026-12-22); set false to disable. */
  deriveHeartbeatFromSessionKey?: boolean;
  debug?: boolean; // Enable debug logging (default: false)
  logLevel?: "off" | "error" | "warning" | "info" | "debug"; // Console log verbosity (default: 'info').
  logSummaryIntervalMs?: number; // Batch retain/recall log summaries over this interval in ms. 0 = log every event. Default: 300000 (5 min).
  retainQueuePath?: string; // Path to JSONL file for buffering failed retains. Default: ~/.openclaw/data/hindsight-retain-queue.jsonl
  /** @deprecated Ignored. agent_end always returns once the retain is durably queued; delivery runs in the background. */
  retainNonBlocking?: boolean;
  retainReleaseFailedHeads?: boolean; // When true (default since 2026-12-22), a terminally failed retain row stops holding its session's delivery slot.
  retainQueueMaxAgeMs?: number; // Max age in ms for queued items. -1 = keep forever (default: -1)
  retainQueueFlushIntervalMs?: number; // How often to attempt flushing the queue in ms. Default: 60000 (1 min)
  /**
   * Regex source matching a human display-name prefix that some channels
   * prepend to user text ("Alice: today weather?"). Supply the name part only
   * (e.g. `Alice|Bob` or `[A-Za-z ]{1,20}`) — the `:` separator and anchoring
   * are added by the plugin. When set, the prefix is removed from both recall
   * queries and retained transcripts. Unset (default) strips nothing; an
   * invalid regex is ignored. (#3070)
   */
  senderPrefixPattern?: string;
  /**
   * Emit per-hook latency lines (`before_prompt_build` recall RPC time,
   * `agent_end` retain RPC time, total hook time) at info level so users can
   * diagnose latency without patching the dist. Default: false.
   */
  debugPerfTiming?: boolean;
  /**
   * Context engine marks admission policy (see assemble-marks.ts DEFAULT_MARKS_POLICY).
   * Declared in openclaw.plugin.json as `astinusMarks`. Kept on ONE line on purpose:
   * manifest.test.ts extracts PluginConfig keys per line, so a nested block would read as four
   * extra top-level fields and fail the schema-parity assertion.
   */
  // prettier-ignore
  astinusMarks?: { pruneAtPressure?: number; pruneToPressure?: number };
}

export interface ServiceConfig {
  id: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

// -----------------------------------------------------------------------------
// Hindsight API types
// -----------------------------------------------------------------------------

// MemoryResult / RecallResponse / ReflectResponse come from the generated
// hindsight-client SDK. We alias MemoryResult → RecallResult so existing code
// paths (formatMemories, etc.) keep the old name.
export type {
  RecallResult as MemoryResult,
  RecallResponse,
  ReflectResponse,
} from "@vectorize-io/hindsight-client";

/**
 * Internal retain payload shape built by `buildRetainRequest`. Not a
 * re-export from the generated client — the generated client's retain()
 * takes bankId + content + options as positional args, whereas we build up a
 * single object inside the plugin and translate it at the call site. Keeping
 * this type local means tests can assert the shape without pulling in
 * generated types.
 */
export interface RetainRequest {
  content: string;
  documentId?: string;
  context?: string;
  metadata?: Record<string, unknown>;
  tags?: string[];
  /** Stable identity reused when an asynchronous retain is retried. */
  operationId?: string;
  /**
   * `'append'` concatenates this content to the existing document text
   * (Hindsight ≥ 0.5 only — older versions silently ignore the field and
   * overwrite). The plugin only sets this when capability detection at
   * service.start() confirmed support; otherwise it falls back to a
   * per-turn document id and leaves this unset.
   */
  updateMode?: "replace" | "append";
  /** Set on a per-turn document id: what this retain is if the API turns out to append. */
  ifAppendSupported?: SessionDocumentVariant;
}

/**
 * The session-document form of a retain built with a per-turn document id because the API was not
 * known to append. The queue switches the row to it before the first submission, once `/version`
 * has answered that it can.
 */
export interface SessionDocumentVariant {
  documentId: string;
  metadata: Record<string, unknown>;
}

/**
 * Stats returned by `GET /v1/default/banks/{bank_id}/stats`. The generated
 * high-level client does not expose this endpoint yet; backfill calls it
 * directly via `fetch`.
 */
export interface BankStats {
  bank_id: string;
  total_nodes: number;
  total_links: number;
  total_documents: number;
  pending_operations: number;
  failed_operations: number;
  pending_consolidation: number;
  last_consolidated_at: string | null;
  total_observations: number;
  nodes_by_fact_type?: Record<string, number>;
  links_by_link_type?: Record<string, number>;
  links_by_fact_type?: Record<string, number>;
  links_breakdown?: Record<string, unknown>;
}
