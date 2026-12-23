/**
 * Startup mandate (feature register L4): a short grounding block in the prepended context of
 * the first prompt the plugin sees for each session key in this gateway process.
 *
 * Restored from the pre-rebuild plugin (d39dcfad0 index.ts:5828-5846), where the text was a
 * constant; it is the default here and can be replaced with `text`. The set of mandated
 * sessions lives in memory, as before, so every session gets the block again after a gateway
 * restart (re-grounding long-running sessions), not only brand-new ones. Default on.
 */

export type StartupMandateOptions = {
  enabled?: boolean;
  /** Block body (without the tags). Default: the pre-rebuild text. */
  text?: string;
};

export const DEFAULT_STARTUP_MANDATE = [
  "Grounding context for this session:",
  "1. Read todos.md, NEXT_SESSION.md, and gateway.md before responding.",
  "2. These files are the canonical handoff between sessions.",
  "3. Verify everything. LLMs hallucinate directories, files, tool availability.",
].join("\n");

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

export function startupMandateBlock(options: StartupMandateOptions | undefined): string {
  const body = options?.text?.trim() || DEFAULT_STARTUP_MANDATE;
  return `<startup_mandate>\n${body}\n</startup_mandate>`;
}

/** Returns the block for a session's first prompt in this process, else null. */
export function createStartupMandate(getOptions: () => StartupMandateOptions | undefined) {
  const mandated = new Set<string>();
  return {
    forPrompt(sessionKey: string | undefined): string | null {
      const options = getOptions();
      if (options?.enabled === false || !sessionKey) return null;
      if (mandated.has(sessionKey)) return null;
      mandated.add(sessionKey);
      return startupMandateBlock(options);
    },
    size(): number {
      return mandated.size;
    },
  };
}

export function registerStartupMandate(params: {
  on: (event: string, handler: (event: any, ctx?: any) => unknown) => void;
  getOptions: () => StartupMandateOptions | undefined;
  log: Logger;
}): void {
  const mandate = createStartupMandate(params.getOptions);
  params.on("before_prompt_build", async (event: any, ctx?: any) => {
    try {
      const sessionKey: string | undefined =
        ctx?.sessionKey || (typeof event?.sessionKey === "string" ? event.sessionKey : undefined);
      const block = mandate.forPrompt(sessionKey);
      if (!block) return undefined;
      params.log.info(`[startup-mandate] ${sessionKey}: delivered`);
      return { prependContext: block };
    } catch (error) {
      params.log.warn(`[startup-mandate] failed: ${String(error)}`);
      return undefined;
    }
  });
}
