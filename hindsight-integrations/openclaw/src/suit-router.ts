/**
 * Suit router: one agent, several desks ("suits"), each with its own standing instructions.
 *
 * A registry file maps session keys to suit directories. On every prompt build the routed
 * session gets its suit's AGENTS.md and SOUL.md appended to the system prompt, and the suit's
 * optional tools.json allowlist; on model resolve it gets the suit's MODEL.md `primary:` model.
 *
 * Registry (`<dir>/registry.json`): `{ "<session key or pattern>": "suits/<name>", "*": ... }`.
 * Keys starting with "_" are comments. Matching: exact key, then the most specific pattern
 * (longest, fewest wildcards; `*` matches one key segment), then "*". Missing files are no-ops.
 *
 * Only sessions of the configured agents are routed, and never subagent sessions (a delegate
 * gets its suit at spawn, or none). Default on (`enabled: false` turns it off).
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export type SuitRouterOptions = {
  enabled?: boolean;
  /** Suits directory. Relative paths resolve against the agent workspace. Default "suits". */
  dir?: string;
  /** Agent ids whose sessions are routed. Default ["main"]. */
  agents?: string[];
};

export type SuitResolution = { suit: string; pattern: string };

export type SuitPromptResult = {
  appendSystemContext?: string;
  toolsAllow?: string[];
};

export type SuitModelResult = { modelOverride: string; providerOverride?: string };

type RegistryCacheEntry = { mtimeMs: number; data: Record<string, string> };
const registryCache = new Map<string, RegistryCacheEntry>();

export function suitsRootFor(
  options: SuitRouterOptions | undefined,
  workspaceDir: string | undefined,
): string | undefined {
  const dir = options?.dir?.trim() || "suits";
  if (isAbsolute(dir)) return dir;
  if (!workspaceDir) return undefined;
  return resolve(workspaceDir, dir);
}

export async function loadSuitRegistry(suitsRoot: string): Promise<Record<string, string>> {
  const path = join(suitsRoot, "registry.json");
  try {
    const st = await stat(path);
    const cached = registryCache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.data;
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const data: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw ?? {})) {
      if (key.startsWith("_") || typeof value !== "string") continue;
      data[key] = value;
    }
    registryCache.set(path, { mtimeMs: st.mtimeMs, data });
    return data;
  } catch {
    return {};
  }
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(
    "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^:]*") + "$",
  );
}

export function resolveSuit(
  registry: Record<string, string>,
  sessionKey: string,
): SuitResolution | null {
  if (!sessionKey) return null;
  if (registry[sessionKey]) return { suit: registry[sessionKey], pattern: sessionKey };
  let best: (SuitResolution & { score: number }) | null = null;
  for (const [pattern, suit] of Object.entries(registry)) {
    if (pattern === "*" || !pattern.includes("*")) continue;
    if (!globToRegExp(pattern).test(sessionKey)) continue;
    const score = pattern.length - (pattern.match(/\*/g) || []).length * 2;
    if (!best || score > best.score) best = { suit, pattern, score };
  }
  if (best) return { suit: best.suit, pattern: best.pattern };
  if (registry["*"]) return { suit: registry["*"], pattern: "*" };
  return null;
}

/** The suit's directory, or undefined when the registry value points outside the suits root. */
export function suitDirFor(suitsRoot: string, suit: string): string | undefined {
  const name = suit.replace(/\\/g, "/").replace(/^\/?suits\//, "");
  const dir = resolve(suitsRoot, name);
  const rel = relative(suitsRoot, dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return dir;
}

/** True for a session key of a routed agent that is not a subagent session. */
export function isRoutedSession(sessionKey: string, options?: SuitRouterOptions): boolean {
  if (!sessionKey || sessionKey.includes(":subagent:")) return false;
  const agents = options?.agents?.length ? options.agents : ["main"];
  return agents.some((agent) => sessionKey.startsWith(`agent:${agent}:`));
}

export async function buildSuitPrompt(
  suitDir: string,
  suit: string,
): Promise<SuitPromptResult> {
  const parts: string[] = [];
  for (const file of ["AGENTS.md", "SOUL.md"]) {
    const content = await readFile(join(suitDir, file), "utf8").catch(() => null);
    if (content && content.trim()) {
      parts.push(`<suit_file name="${file}">\n${content.trim()}\n</suit_file>`);
    }
  }
  const result: SuitPromptResult = {};
  if (parts.length) {
    result.appendSystemContext = `<suit name="${suit}">\n${parts.join("\n")}\n</suit>`;
  }
  const toolsRaw = await readFile(join(suitDir, "tools.json"), "utf8").catch(() => null);
  if (toolsRaw) {
    try {
      const tools = JSON.parse(toolsRaw);
      if (Array.isArray(tools) && tools.length > 0 && tools.every((t) => typeof t === "string")) {
        result.toolsAllow = tools;
      }
    } catch {
      // A malformed allowlist is ignored, never applied partially.
    }
  }
  return result;
}

/** MODEL.md `primary: provider/model`, split so the host switches provider too. */
export async function readSuitModel(suitDir: string): Promise<SuitModelResult | undefined> {
  const modelMd = await readFile(join(suitDir, "MODEL.md"), "utf8").catch(() => null);
  if (!modelMd) return undefined;
  const match = modelMd.match(/^primary:\s*(\S+)\s*$/m);
  if (!match) return undefined;
  const ref = match[1];
  const slash = ref.indexOf("/");
  if (slash <= 0) return { modelOverride: ref };
  return { modelOverride: ref.slice(slash + 1), providerOverride: ref.slice(0, slash) };
}

type HookCtx = { sessionKey?: string; workspaceDir?: string } | undefined;
type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

/**
 * Registers the two router hooks. `getOptions` is read on every call, so a config reload
 * switches the router on or off without re-registration.
 */
export function registerSuitRouter(params: {
  on: (event: string, handler: (event: any, ctx?: any) => unknown) => void;
  getOptions: () => SuitRouterOptions | undefined;
  log: Logger;
  onError?: (source: string, error: unknown, workspaceDir: string | undefined) => void;
}): void {
  const lastLogged = new Map<string, string>();
  const route = async (event: any, ctx: HookCtx) => {
    const options = params.getOptions() ?? {};
    if (options?.enabled === false) return undefined;
    const sessionKey =
      ctx?.sessionKey || (typeof event?.sessionKey === "string" ? event.sessionKey : "");
    if (!isRoutedSession(sessionKey, options)) return undefined;
    const suitsRoot = suitsRootFor(options, ctx?.workspaceDir);
    if (!suitsRoot) return undefined;
    const resolved = resolveSuit(await loadSuitRegistry(suitsRoot), sessionKey);
    if (!resolved) return undefined;
    const suitDir = suitDirFor(suitsRoot, resolved.suit);
    if (!suitDir) {
      params.log.warn(`[suit-router] ${sessionKey}: suit ${resolved.suit} is outside ${suitsRoot}`);
      return undefined;
    }
    return { sessionKey, resolved, suitDir };
  };

  params.on("before_prompt_build", async (event: any, ctx?: HookCtx) => {
    try {
      const routed = await route(event, ctx);
      if (!routed) return undefined;
      const result = await buildSuitPrompt(routed.suitDir, routed.resolved.suit);
      const line =
        `${routed.resolved.suit} (match: ${routed.resolved.pattern}; ` +
        `${result.appendSystemContext?.length ?? 0} chars` +
        `${result.toolsAllow ? `; ${result.toolsAllow.length} tools` : ""})`;
      if (lastLogged.get(routed.sessionKey) !== line) {
        lastLogged.set(routed.sessionKey, line);
        params.log.info(`[suit-router] ${routed.sessionKey} -> ${line}`);
      }
      return result.appendSystemContext || result.toolsAllow ? result : undefined;
    } catch (error) {
      params.log.warn(`[suit-router] before_prompt_build failed: ${String(error)}`);
      params.onError?.("suit-router-prompt", error, ctx?.workspaceDir);
      return undefined;
    }
  });

  params.on("before_model_resolve", async (event: any, ctx?: HookCtx) => {
    try {
      const routed = await route(event, ctx);
      if (!routed) return undefined;
      const model = await readSuitModel(routed.suitDir);
      if (!model) return undefined;
      const line = `model ${model.providerOverride ? `${model.providerOverride}/` : ""}${model.modelOverride} (suit: ${routed.resolved.suit})`;
      const key = `${routed.sessionKey}#model`;
      if (lastLogged.get(key) !== line) {
        lastLogged.set(key, line);
        params.log.info(`[suit-router] ${routed.sessionKey} -> ${line}`);
      }
      return model;
    } catch (error) {
      params.log.warn(`[suit-router] before_model_resolve failed: ${String(error)}`);
      params.onError?.("suit-router-model", error, ctx?.workspaceDir);
      return undefined;
    }
  });
}
