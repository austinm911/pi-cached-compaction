/**
 * Whether this Pi process runs a T3 Code subagent thread.
 *
 * T3 Code starts every thread, delegated children included, as `pi --mode rpc`, which has a UI context, so
 * `ctx.hasUI` cannot tell them apart, and T3 sets the same environment for both. T3 records the relationship
 * on the thread itself (`relationshipToParent: "subagent"`), so this asks T3's MCP server, which the child
 * already reaches through T3_MCP_URL and T3_MCP_BEARER_TOKEN: `orchestrator_capabilities` names the calling
 * thread, and `t3_thread_read` returns its lineage.
 */
const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 3_000;

type JsonRpcResult = { result?: unknown; error?: { message?: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBody(body: string, contentType: string): JsonRpcResult {
	if (!contentType.includes("text/event-stream")) return JSON.parse(body) as JsonRpcResult;
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		if (data) return JSON.parse(data) as JsonRpcResult;
	}
	throw new Error("the MCP response had no JSON-RPC payload");
}

function structured(result: unknown): Record<string, unknown> | undefined {
	return isRecord(result) && isRecord(result.structuredContent) ? result.structuredContent : undefined;
}

/** True or false when T3 answered; undefined outside T3 Code or when the lookup failed. */
export async function isT3Subagent(env: NodeJS.ProcessEnv = process.env): Promise<boolean | undefined> {
	const endpoint = env.T3_MCP_URL;
	const token = env.T3_MCP_BEARER_TOKEN;
	if (!endpoint || !token) return undefined;
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	let sessionId: string | undefined;
	let nextId = 1;
	const post = async (method: string, params: unknown, notification = false) => {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
				"content-type": "application/json",
				"mcp-protocol-version": PROTOCOL,
				...(sessionId ? { "mcp-session-id": sessionId } : {}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notification ? {} : { id: nextId++ }) }),
			signal,
		});
		sessionId = response.headers.get("mcp-session-id") ?? sessionId;
		const body = await response.text();
		if (notification) return undefined;
		if (!response.ok) throw new Error(`MCP ${method} failed (${response.status})`);
		const parsed = parseBody(body, response.headers.get("content-type") ?? "");
		if (parsed.error) throw new Error(parsed.error.message ?? `MCP ${method} failed`);
		return parsed.result;
	};
	const callTool = (name: string, args: Record<string, unknown>) => post("tools/call", { name, arguments: args });
	try {
		await post("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "pi-cached-compaction", version: "1" } });
		await post("notifications/initialized", {}, true);
		const threadId = structured(await callTool("orchestrator_capabilities", {}))?.parentThreadId;
		if (typeof threadId !== "string") return undefined;
		const thread = structured(await callTool("t3_thread_read", { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 }))?.thread;
		return isRecord(thread) ? thread.relationshipToParent === "subagent" : undefined;
	} catch {
		return undefined;
	}
}
