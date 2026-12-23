/**
 * Compile a session glob into a regex.
 *
 * `*` matches any non-colon characters, while `**` can span colons.
 */
export function compileSessionPattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^:]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Compile all configured ignore patterns once at startup. */
export function compileSessionPatterns(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => compileSessionPattern(pattern));
}

/** Cron and heartbeat sessions: agent:<id>:(cron|heartbeat):... One definition, two callers. */
export const OPERATIONAL_SESSION_PATTERN = /^agent:[^:]+:(cron|heartbeat):/;

export function isOperationalSessionKey(sessionKey: string | undefined): boolean {
  return typeof sessionKey === "string" && OPERATIONAL_SESSION_PATTERN.test(sessionKey);
}

/** Host-internal sessions: agent:<id>:internal-session-effects:<run>. Same test as the host. */
export const INTERNAL_SESSION_EFFECTS_SEGMENT = "internal-session-effects";

export function isInternalSessionEffectsKey(sessionKey: string | undefined): boolean {
  if (typeof sessionKey !== "string" || !sessionKey.startsWith("agent:")) {
    return false;
  }
  const agentEnd = sessionKey.indexOf(":", 6);
  return agentEnd >= 0 && sessionKey.startsWith(`${INTERNAL_SESSION_EFFECTS_SEGMENT}:`, agentEnd + 1);
}

/** Check whether a session key matches any compiled ignore pattern. */
export function matchesSessionPattern(sessionKey: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(sessionKey));
}
