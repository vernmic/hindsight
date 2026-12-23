// "Remember" trigger (Vern 2026-12-20, P0 pipeline O7): when the user's message is an explicit
// request to remember something, save it to Hindsight at once and tell the agent it was saved.
//
// Separate from the retain pipeline on purpose (Vern: "i dont want it complicating the retain
// pipeline"): the quality gate, cadence and durable turns are untouched. The save is one direct
// retain of the user's own words, tagged `remember`, on a document keyed by session and text, so
// a prompt rebuild inside the same run (tool loops, steer) or a repeated request replaces the
// same document instead of storing it twice. The note given to the agent is information, not an
// instruction (Vern 12-20: inserts must read as informational, never as command injection).

import { createHash } from "node:crypto";

export type RememberOptions = {
  /** Default true. */
  enabled?: boolean;
  /** Tags on the saved memory besides the configured retain tags. Default ["remember"]. */
  tags?: string[];
  /** Milliseconds to wait for the server to accept the save. Default 8000. */
  timeoutMs?: number;
};

export type RememberTarget = {
  bankId: string;
  documentBase: string;
  retain: (
    req: {
      content: string;
      documentId: string;
      context: string;
      tags: string[];
      metadata: Record<string, string>;
    },
    signal: AbortSignal
  ) => Promise<void>;
  metadata: Record<string, string>;
  baseTags: string[];
};

type Logger = { info: (m: string) => void; warn: (m: string) => void };

const DEFAULT_TAGS = ["remember"];
const DEFAULT_TIMEOUT_MS = 8000;
const MIN_CONTENT_CHARS = 8;
const MAX_CONTENT_CHARS = 4000;
const RESULT_CACHE_MAX = 500;

// Start of the message OR of any later sentence or line (12-22 OC2: "Claude here, test 5. Remember
// that ..." was missed), an optional vocative ("@bot " or "Fizban, "), optional "please", then the
// verb. A bare name without a comma is not taken as a vocative, so "we remember that ..." and
// "do you remember ..." never match. The content runs to the end of that paragraph.
const REMEMBER_RE =
  /(?:^|[.!?]\s+|\n\s*)(?:@[\w.-]{1,40}[\s,:]+|[a-z][\w-]{1,30}\s*[,:]\s*)?(?:please[\s,]+)?(?:remember|memorize|memorise|don't forget|do not forget)(?:\s+(?:that|this))?\s*[:,-]?\s+([^\n]+(?:\n(?!\s*\n)[^\n]+)*)/i;

/** The content to save when `text` is an explicit request to remember it, else null. */
export function parseRememberRequest(text: string | undefined | null): string | null {
  if (typeof text !== "string") return null;
  const m = REMEMBER_RE.exec(text.trim());
  if (!m) return null;
  const content = m[1].trim();
  if (content.length < MIN_CONTENT_CHARS) return null;
  // "remember when/how/what ...?" is a question about the past, not a request to store.
  if (/^(?:when|how|what|where|who|why|if|whether)\b/i.test(content)) return null;
  if (content.endsWith("?")) return null;
  return content.slice(0, MAX_CONTENT_CHARS);
}

export function rememberEnabled(options: RememberOptions | undefined): boolean {
  return options?.enabled !== false;
}

function contentHash(text: string): string {
  return createHash("sha256")
    .update(text.trim().toLowerCase().replace(/\s+/g, " "))
    .digest("hex")
    .slice(0, 16);
}

function noteBlock(body: string): string {
  return `<hindsight_saved>\n${body}\n</hindsight_saved>`;
}

/** Information for the agent; it asks for nothing. */
export function savedNote(bankId: string, content: string): string {
  return noteBlock(
    `For information: the user's request to remember was saved to long-term memory (bank ${bankId}) when this message arrived: "${content}"`
  );
}

export function failedNote(content: string, reason: string): string {
  return noteBlock(
    `For information: the user's request to remember could not be saved automatically (${reason}): "${content}". It is not in long-term memory yet.`
  );
}

export function registerRememberTrigger(params: {
  on: (event: string, handler: (event: any, ctx?: any) => unknown) => void;
  getOptions: () => RememberOptions | undefined;
  /** The user's message with channel envelopes removed. */
  cleanText: (text: string) => string;
  /** The user's message for this prompt build (hosts that send only `prompt` need extraction). */
  userText?: (event: any) => string | null | undefined;
  /** Bank and client for this session, or null when Hindsight does not serve it. */
  resolveTarget: (ctx: any) => Promise<RememberTarget | null>;
  log: Logger;
}): { results: Map<string, string> } {
  // Per session and text: the note already given, so a rebuild in the same run repeats the
  // same note without saving again.
  const results = new Map<string, string>();
  params.on("before_prompt_build", async (event: any, ctx?: any) => {
    const options = params.getOptions();
    if (!rememberEnabled(options)) return undefined;
    const sessionKey: string | undefined =
      ctx?.sessionKey || (typeof event?.sessionKey === "string" ? event.sessionKey : undefined);
    if (!sessionKey || /:(?:heartbeat|cron)(?::|$)/.test(sessionKey)) return undefined;
    const direct =
      typeof event?.currentUserMessage === "string" && event.currentUserMessage.trim()
        ? event.currentUserMessage
        : typeof event?.rawMessage === "string"
          ? event.rawMessage
          : "";
    // OC2 12-22: chat.send runs carry only the assembled `prompt`; the host's extraction (the same
    // one recall uses) finds the user's message in it without reading injected notes or memories.
    const raw = direct || (params.userText?.(event) ?? "") || "";
    if (!raw) return undefined;
    let content: string | null;
    let cleaned = "";
    try {
      cleaned = params.cleanText(raw);
      content = parseRememberRequest(cleaned);
    } catch (error) {
      params.log.warn(`[remember] ${sessionKey}: parse failed: ${String(error)}`);
      return undefined;
    }
    if (!content) {
      // A mention that is not a request shape: logged so missed requests can be tuned.
      if (/\b(?:remember|memori[sz]e|forget)\b/i.test(raw)) {
        params.log.info(
          `[remember] ${sessionKey}: mention not taken as a request (cleaned ${cleaned.length} chars: ${JSON.stringify(cleaned.slice(0, 120))})`
        );
      }
      return undefined;
    }
    const hash = contentHash(content);
    const cacheKey = `${sessionKey}::${hash}`;
    const cached = results.get(cacheKey);
    if (cached) return { prependContext: cached };

    let note: string;
    try {
      const target = await params.resolveTarget(ctx);
      if (!target) return undefined;
      const tags = [
        ...new Set(
          [...target.baseTags, ...(options?.tags ?? DEFAULT_TAGS)]
            .map((t) => t.trim())
            .filter(Boolean)
        ),
      ];
      const timeoutMs =
        typeof options?.timeoutMs === "number" && options.timeoutMs > 0
          ? options.timeoutMs
          : DEFAULT_TIMEOUT_MS;
      await target.retain(
        {
          content,
          documentId: `${target.documentBase}:remember:${hash}`,
          context: "explicit request from the user to remember this",
          tags,
          metadata: { ...target.metadata, retention_scope: "remember" },
        },
        AbortSignal.timeout(timeoutMs)
      );
      note = savedNote(target.bankId, content);
      params.log.info(
        `[remember] ${sessionKey}: saved to bank ${target.bankId} (${content.length} chars)`
      );
    } catch (error) {
      const reason =
        error instanceof DOMException && error.name === "TimeoutError"
          ? "the memory server did not answer in time"
          : "the memory server refused or failed";
      params.log.warn(`[remember] ${sessionKey}: save failed: ${String(error)}`);
      note = failedNote(content, reason);
    }
    if (results.size >= RESULT_CACHE_MAX) {
      const oldest = results.keys().next().value;
      if (oldest !== undefined) results.delete(oldest);
    }
    results.set(cacheKey, note);
    return { prependContext: note };
  });
  return { results };
}
