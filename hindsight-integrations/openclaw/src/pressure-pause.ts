/**
 * Pressure pause (feature register L11; Vern 2026-09-21): while a desk chat is near its context
 * limit, stop adding memory to it. Recall, the inject-folder drain (enrich output, heartbeat file)
 * and the enrich run itself are skipped until the chat recedes.
 *
 * The old plugin read a pressure file written by pressure_watch.py (suspend at 0.8 of the window);
 * that writer is gone since 2026-10-06. This reads the context engine's own last assembled view
 * instead: viewTokens / tokenBudget of the session's newest assemble (getLastAssembleFact), which is
 * the post-prune view the model actually received. Fail-open: no fact, no budget or any read error
 * means "not paused".
 *
 * Config `pressurePause` (default ON): { enabled, pauseAtPressure (default 0.8) }.
 */
import { getLastAssembleFact } from "./context-engine.js";

export type PressurePauseOptions = {
  enabled?: boolean;
  /** Pause when the last assembled view is at or above this fraction of its token budget. */
  pauseAtPressure?: number;
};

export type ResolvedPressurePause = { enabled: boolean; pauseAtPressure: number };

export const DEFAULT_PAUSE_AT_PRESSURE = 0.8;

export function resolvePressurePause(raw: PressurePauseOptions | undefined): ResolvedPressurePause {
  const at = raw?.pauseAtPressure;
  return {
    enabled: raw?.enabled !== false,
    pauseAtPressure:
      typeof at === "number" && Number.isFinite(at) && at > 0 && at <= 1 ? at : DEFAULT_PAUSE_AT_PRESSURE,
  };
}

type FactReader = (
  stateRoot: string,
  sessionKey: string
) => { viewTokens: number; tokenBudget: number | null } | undefined;

/** The session's last assembled pressure (0..n), or null when the engine has not assembled it. */
export function sessionPressure(
  stateRoot: string | undefined,
  sessionKey: string | undefined,
  readFact: FactReader = getLastAssembleFact
): number | null {
  if (!stateRoot || !sessionKey) return null;
  try {
    const fact = readFact(stateRoot, sessionKey);
    if (!fact || typeof fact.tokenBudget !== "number" || fact.tokenBudget <= 0) return null;
    if (!Number.isFinite(fact.viewTokens) || fact.viewTokens < 0) return null;
    return fact.viewTokens / fact.tokenBudget;
  } catch {
    return null;
  }
}

/** True when memory injection should pause for this session. Never throws. */
export function isRecallPaused(
  stateRoot: string | undefined,
  sessionKey: string | undefined,
  options: PressurePauseOptions | undefined,
  readFact: FactReader = getLastAssembleFact
): { paused: boolean; pressure: number | null } {
  const cfg = resolvePressurePause(options);
  if (!cfg.enabled) return { paused: false, pressure: null };
  const pressure = sessionPressure(stateRoot, sessionKey, readFact);
  return { paused: pressure !== null && pressure >= cfg.pauseAtPressure, pressure };
}
