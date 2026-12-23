/**
 * Drops the messages a host plugin pushed into a running turn (OpenClaw's Advisor
 * steering a run off course): role "user", but text no user wrote. Kept, they were
 * stored as the user's words, moved where a run's retention starts, and counted as
 * turns (#6918). OpenClaw stamps them with `__openclaw.pluginSteering`. `display:
 * false` and `internal_system` provenance are not used as signals: OpenClaw also sets
 * them on real requests (goal resumes, cron prompts, agent-run prompts).
 */
export function withoutPluginSteering<T>(messages: T[]): T[] {
  return messages.filter((m: any) => m?.__openclaw?.pluginSteering === undefined);
}
