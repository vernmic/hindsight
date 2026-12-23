/**
 * Inject folder: a mailbox other processes write into, delivered once into the next prompt.
 *
 * Before each prompt build:
 * - every plain file in `<dir>` (not dotfiles) is read, delivered as `<injected file="name">`
 *   in the turn's prepended context, and deleted, so it reaches exactly one turn;
 * - `<dir>/astinus/<safe session key>.md` is delivered only to its own session (keyed files
 *   older than `keyedMaxAgeHours` are swept first, so stale output is never served);
 * - `<dir>/astinus-context.md` is the fallback for sessions without a key, so a keyed session
 *   skips it (it would otherwise get the same content twice);
 * - heartbeat sessions (key contains ":heartbeat") also get `heartbeatFile`, which is kept.
 * Other directories are skipped. Failures never break the prompt.
 *
 * `writeInjectError` is the error mailbox: failures worth knowing on the next turn are written
 * here and delivered by the same drain. Default on (`enabled: false` turns it off).
 */
import { mkdirSync } from "node:fs";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export type InjectFolderOptions = {
  enabled?: boolean;
  /** Mailbox directory. Relative paths resolve against the agent workspace. Default "inject". */
  dir?: string;
  /** File given to heartbeat sessions every turn (not consumed). Relative to the workspace.
   *  Default "heartbeat-full.md"; an empty string turns it off. */
  heartbeatFile?: string;
  /** Keyed per-session files older than this are deleted unread. Default 6. */
  keyedMaxAgeHours?: number;
};

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

function resolveIn(workspaceDir: string | undefined, path: string): string | undefined {
  if (isAbsolute(path)) return path;
  if (!workspaceDir) return undefined;
  return resolve(workspaceDir, path);
}

export function injectDirFor(
  options: InjectFolderOptions | undefined,
  workspaceDir: string | undefined,
): string | undefined {
  return resolveIn(workspaceDir, options?.dir?.trim() || "inject");
}

/** Same sanitizer as the enrich writer and the Python sidecar: [^a-zA-Z0-9_.-] -> _, 120 chars. */
export function keyedFileName(sessionKey: string): string {
  return `${sessionKey.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120)}.md`;
}

function block(name: string, content: string): string {
  return `<injected file="${name}">\n${content}\n</injected file="${name}">`;
}

async function readAndDelete(path: string): Promise<string | null> {
  try {
    const content = await readFile(path, "utf8");
    await unlink(path);
    return content;
  } catch {
    return null;
  }
}

/** Drains the mailbox for one prompt. Returns the blocks in delivery order. */
export async function drainInjectFolder(params: {
  dir: string;
  sessionKey: string | undefined;
  keyedMaxAgeHours?: number;
  now?: number;
}): Promise<string[]> {
  const { dir, sessionKey } = params;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const blocks: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      if (entry.name !== "astinus" || !sessionKey) continue;
      const keyedDir = join(dir, "astinus");
      const cutoff =
        (params.now ?? Date.now()) - (params.keyedMaxAgeHours ?? 6) * 3600 * 1000;
      for (const name of await readdir(keyedDir).catch(() => [] as string[])) {
        if (!name.endsWith(".md")) continue;
        const path = join(keyedDir, name);
        const st = await stat(path).catch(() => null);
        if (st && st.mtimeMs < cutoff) await unlink(path).catch(() => {});
      }
      const own = keyedFileName(sessionKey);
      const content = await readAndDelete(join(keyedDir, own));
      if (content !== null) blocks.push(block(`astinus/${own}`, content));
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name === "astinus-context.md" && sessionKey) continue;
    const content = await readAndDelete(join(dir, entry.name));
    if (content !== null) blocks.push(block(entry.name, content));
  }
  return blocks;
}

/** Writes an error note into the mailbox; it is delivered on the next turn. Never throws. */
export async function writeInjectError(dir: string, source: string, error: unknown): Promise<void> {
  try {
    mkdirSync(dir, { recursive: true });
    const when = new Date().toISOString();
    const safe = source.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
    const message = String((error as { stack?: unknown })?.stack ?? error).slice(0, 2000);
    await writeFile(
      join(dir, `err-${safe}-${when.replace(/[:.]/g, "-")}-${Math.floor(Math.random() * 100000)}.md`),
      `## Error: ${source}\n**When:** ${when}\n\n\`\`\`\n${message}\n\`\`\`\n`,
      "utf8",
    );
  } catch {
    // The mailbox is best effort; the caller has already logged the failure.
  }
}

export function registerInjectFolder(params: {
  on: (event: string, handler: (event: any, ctx?: any) => unknown) => void;
  getOptions: () => InjectFolderOptions | undefined;
  log: Logger;
  /** Pressure pause (L11): while true for a session, nothing is drained or given to it; files
   *  stay in the mailbox for a later turn (keyed files still expire after keyedMaxAgeHours). */
  isPaused?: (sessionKey: string | undefined) => boolean;
}): void {
  params.on("before_prompt_build", async (event: any, ctx?: any) => {
    const options = params.getOptions() ?? {};
    if (options?.enabled === false) return undefined;
    const sessionKey: string | undefined =
      ctx?.sessionKey || (typeof event?.sessionKey === "string" ? event.sessionKey : undefined);
    try {
      if (params.isPaused?.(sessionKey)) {
        params.log.info(`[inject] ${sessionKey ?? "(no session)"}: paused (context pressure)`);
        return undefined;
      }
    } catch {
      // fail open: a pause check that throws never blocks delivery
    }
    const parts: string[] = [];
    try {
      const dir = injectDirFor(options, ctx?.workspaceDir);
      if (dir) {
        const drained = await drainInjectFolder({
          dir,
          sessionKey,
          keyedMaxAgeHours: options.keyedMaxAgeHours,
        });
        if (drained.length) {
          params.log.info(`[inject] ${sessionKey ?? "(no session)"}: delivered ${drained.length} file(s)`);
        }
        parts.push(...drained);
      }
    } catch (error) {
      params.log.warn(`[inject] drain failed: ${String(error)}`);
    }
    try {
      const heartbeatFile = (options.heartbeatFile ?? "heartbeat-full.md").trim();
      if (sessionKey?.includes(":heartbeat") && heartbeatFile) {
        const path = resolveIn(ctx?.workspaceDir, heartbeatFile);
        const content = path ? await readFile(path, "utf8").catch(() => null) : null;
        if (content && content.trim()) parts.push(block(heartbeatFile, content));
      }
    } catch (error) {
      params.log.warn(`[inject] heartbeat file failed: ${String(error)}`);
    }
    return parts.length ? { prependContext: parts.join("\n\n") } : undefined;
  });
}
