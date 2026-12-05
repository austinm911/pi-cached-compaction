/**
 * T3 Code stops an idle Pi thread's process 30 minutes after its last turn ends
 * (NO_NATIVE_RESUME_IDLE_TIMEOUT_MS in T3's ProviderSessionManager, since Pi reports no native resume).
 * Opening or reading the thread does not reset that clock; only a turn or provider activity does.
 * T3 waits 1 second after SIGTERM, so a compaction must finish before the unload, not during it.
 * T3 keeps the process past 30 minutes only while Pi has background work (an async subagent or a
 * Pi-started turn), which this extension cannot see. See pingdotgg/t3code#49036.
 */
export const T3_IDLE_UNLOAD_MS = 30 * 60_000;
/** Long enough for a large cached compaction (30-70 s observed) to finish before T3 stops Pi. */
export const T3_UNLOAD_LEAD_MS = 2 * 60_000;

/** True when T3 Code started this Pi process. T3 gives every thread its MCP endpoint. */
export function runsUnderT3(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.T3_MCP_URL);
}

/**
 * When to compact so the summary is written before T3 stops Pi, or undefined when the cache
 * expires first and the usual before-expiry timer covers it.
 */
export function unloadCompactAt(expiresAt: number, idleSince: number): number | undefined {
	const unloadAt = idleSince + T3_IDLE_UNLOAD_MS;
	if (expiresAt <= unloadAt) return undefined;
	return unloadAt - T3_UNLOAD_LEAD_MS;
}
