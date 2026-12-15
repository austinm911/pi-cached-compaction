import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateCost, contentText, type Api, type AssistantMessage, type Model, type Usage } from "@earendil-works/pi-ai";
import { convertToLlm, getAgentDir, getLastAssistantUsage, getLatestCompactionEntry, keyHint, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cacheState, hasExplicitPromptCache, isKimiOnMoonshot, type CacheState } from "./cache-state.ts";
import {
	checkpointSummary,
	isPlainObject,
	keptStart,
	messageArrayKey,
	piCompactionInput,
	projectSystemPrompt,
	summaryInstruction,
	summaryPayload,
	trailingMessages,
	withKimiLongCache,
	withoutHiddenDeclarations,
	withSharedPrefixCache,
	type CachedPrefix,
	type PrefixMismatch,
} from "./cached-request.ts";
import { autoCompactionEnabled, loadConfig } from "./config.ts";
import { isT3Subagent } from "./t3-lineage.ts";
import { runsUnderT3, T3_IDLE_UNLOAD_MS, unloadCompactAt } from "./t3-unload.ts";
import { CHECKPOINT_TYPE, captureIdentity, identityMismatch, makeCheckpoint, restoreCheckpoint } from "./request-checkpoint.ts";
import {
	appendTrace,
	comparison,
	describeTrace,
	expiryOutcome,
	formatDuration,
	formatRemaining,
	formatTokens,
	readTraces,
	TRACE_PATH_LABEL,
	traceDetails,
	type CompactTrace,
	type TraceEvent,
	type TraceRecord,
	type TraceUsage,
	type Trigger,
} from "./trace.ts";

interface RequestCandidate {
	transcript: AgentMessage[];
	inputEntryId: string | null;
	identity: ReturnType<typeof captureIdentity>;
	/** Absent only for the Claude bridge, which checks its own forked conversation. */
	prefix?: CachedPrefix;
	model: Model<Api>;
	at: number;
	/** The system prompt the provider saw. Pi resets a before_agent_start replacement when the run settles, so it is read while the request is in flight. */
	systemPrompt: string;
	/** Active tools whose declarations Pi left out of the request. The transcript still declares them. */
	hiddenTools: string[];
}

interface CapturedRequest extends RequestCandidate {
	responseEntryId: string;
	cache: CacheState;
}

interface CachedPath {
	request: CapturedRequest;
	prefix?: CachedPrefix;
	trailing: AgentMessage[];
	cache: CacheState;
}

const STATUS_KEY = "cached-compaction";
const CARD_TYPE = "cached-compaction";
const PREFIX_MISMATCH = "pi-cached-compaction: request prefix differs from the cached request";
const BRIDGE_API = "claude-bridge";
const FORK_REQUEST_HEADER = "x-claude-bridge-fork";
const EXPIRY_LEAD_MS = 20_000;
const WARNING_MS = 30_000;
const RETENTION_MARKER = "PI_CACHED_COMPACTION_RETENTION";
const INTERACTIVE_OWNER = Symbol.for("pi-cached-compaction.interactive-long-retention");

// Only OpenAI keeps tool_choice out of the cached prefix; elsewhere changing it costs cache.
function isOpenAiResponses(model: Model<Api>): boolean {
	return model.provider === "openai" && model.api === "openai-responses";
}

function sharedPrefixKey(model: Model<Api>, cwd: string): string | undefined {
	if (!hasExplicitPromptCache(model) || process.env.PI_CACHE_RETENTION !== "long") return undefined;
	return `pi-${createHash("sha256").update(cwd).digest("hex").slice(0, 40)}`;
}

function traceUsage(usage: Usage): TraceUsage {
	return { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost: usage.cost.total };
}

function applyRetention(preferLong: boolean, interactive: boolean): void {
	const current = process.env.PI_CACHE_RETENTION;
	if (current !== undefined && process.env[RETENTION_MARKER] !== current) return;
	const host = globalThis as Record<symbol, unknown>;
	if (preferLong && interactive) {
		process.env.PI_CACHE_RETENTION = process.env[RETENTION_MARKER] = "long";
		host[INTERACTIVE_OWNER] = true;
	} else if (interactive || !host[INTERACTIVE_OWNER]) {
		delete process.env.PI_CACHE_RETENTION;
		delete process.env[RETENTION_MARKER];
		host[INTERACTIVE_OWNER] = false;
	}
}

export default function cachedCompaction(pi: ExtensionAPI) {
	const config = loadConfig();

	let pendingTranscript: { messages: AgentMessage[]; inputEntryId: string | null } | undefined;
	// Pi sets this object's hiddenTools after before_agent_start returns, so it is read at capture, not here.
	let runPromptOptions: { readonly hiddenTools: readonly string[] } | undefined;
	const hiddenTools = () => [...(runPromptOptions?.hiddenTools ?? [])];
	let candidate: RequestCandidate | undefined;
	let captured: CapturedRequest | undefined;
	let missingCapture = "no successful request captured since startup";
	const retention = () => process.env.PI_CACHE_RETENTION ?? "short";
	const recover = (ctx: ExtensionContext) => {
		const restored = restoreCheckpoint({ entries: ctx.sessionManager.getBranch(), sessionId: ctx.sessionManager.getSessionId(),
			model: ctx.model, thinking: pi.getThinkingLevel(), retention: retention() });
		if ("request" in restored) captured = restored.request;
		else missingCapture = restored.reason;
	};
	/** Whether T3 Code runs this session as a subagent; asked once, since a thread's lineage never changes. */
	let subagent: boolean | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	/** When T3 Code's idle clock last started: it restarts when a run settles and when it opens Pi. */
	let idleSince = Date.now();
	let expiryCompaction = false;
	// Shown only once the summary request is sent: a compaction cancelled before then has nothing to announce.
	let expiryNotice: string | undefined;
	const notifyOutcome = (ctx: ExtensionContext, record: CompactTrace) => {
		const outcome = expiryOutcome(record);
		if (outcome && ctx.hasUI) ctx.ui.notify(outcome.message, outcome.type);
	};
	const announceExpiryCompaction = (ctx: ExtensionContext) => {
		if (expiryNotice !== undefined && ctx.hasUI) ctx.ui.notify(expiryNotice, "info");
		expiryNotice = undefined;
	};
	let compactionTrigger: Trigger | undefined;
	let decision: Extract<TraceRecord, { event: "compact" }> | undefined;
	let traceError: string | undefined;
	let cardTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingCard: TraceRecord[] | undefined;

	const trace = <E extends TraceEvent>(ctx: ExtensionContext, event: E) => {
		const record = { ...event, at: new Date().toISOString(), session: ctx.sessionManager.getSessionId() };
		try {
			appendTrace(record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI && message !== traceError) ctx.ui.notify(`pi-cached-compaction could not write ${TRACE_PATH_LABEL}: ${message}`, "warning");
			traceError = message;
		}
		return record;
	};

	pi.registerEntryRenderer<{ records: TraceRecord[] }>(CARD_TYPE, (entry, { expanded }, theme) => {
		const records = entry.data?.records;
		if (!records?.length) return undefined;
		const lines = [`${theme.fg("accent", "cached compaction")}${expanded ? "" : `  ${theme.fg("muted", "(")}${keyHint("app.tools.expand", "for details")}${theme.fg("muted", ")")}`}`];
		for (const record of records) {
			const line = describeTrace(record);
			const missed = record.event === "failed" || (record.event === "compact" && (record.outcome !== "cached" || record.response?.usage.cacheRead === 0));
			lines.push(missed ? theme.fg("warning", line) : line);
			const versus = record.event === "compact" ? comparison(record) : undefined;
			if (versus) {
				const text = `         ${versus.text}`;
				lines.push(versus.ratio <= 0.95 ? theme.fg("success", text) : versus.ratio >= 1.05 ? theme.fg("warning", text) : text);
			}
			if (expanded && record.event === "compact") lines.push(...traceDetails(record).map((detail) => theme.fg("dim", `         ${detail}`)));
		}
		if (expanded) lines.push(theme.fg("dim", `log: ${TRACE_PATH_LABEL}`));
		return new Text(lines.join("\n"), 1, 0);
	});
	const showCard = (records: TraceRecord[]) => pi.appendEntry<{ records: TraceRecord[] }>(CARD_TYPE, { records });
	const flushCard = () => {
		clearTimeout(cardTimer);
		cardTimer = undefined;
		const records = pendingCard;
		pendingCard = undefined;
		if (records) showCard(records);
	};

	const stopTimer = (ctx: ExtensionContext) => {
		clearInterval(ticker);
		ticker = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	};
	const forget = (ctx: ExtensionContext, reason: string) => {
		pendingTranscript = undefined;
		candidate = undefined;
		captured = undefined;
		missingCapture = reason;
		stopTimer(ctx);
	};

	const compactBeforeExpiry = (ctx: ExtensionContext, remainingMs: number, t3UnloadInMs?: number) => {
		if (!config.compactBeforeExpiry) return;
		const secondsLeft = Math.ceil(remainingMs / 1000);
		const t3UnloadInSeconds = t3UnloadInMs === undefined ? undefined : Math.max(0, Math.ceil(t3UnloadInMs / 1000));
		// A finished subagent is not resumed, so a summary written for its next turn would never be read.
		if (subagent) return trace(ctx, { event: "expiry", action: "skip", reason: "this session is a T3 Code subagent", secondsLeft, t3UnloadInSeconds });
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		const skip = (reason: string) => trace(ctx, { event: "expiry", action: "skip", reason, secondsLeft, contextTokens, t3UnloadInSeconds });
		const minTokens = t3UnloadInSeconds === undefined ? config.minContextTokens : config.t3UnloadMinContextTokens;
		const minLabel = t3UnloadInSeconds === undefined ? "minContextTokens" : "t3UnloadMinContextTokens";
		let compactionOn: boolean;
		try {
			compactionOn = autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined);
		} catch (error) {
			return skip(`Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!compactionOn) return skip("automatic compaction is off in Pi's settings");
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return skip("Pi is busy or has queued messages");
		if (contextTokens === undefined) return skip("the context size is unknown");
		if (contextTokens < minTokens) {
			return skip(`the context holds ${formatTokens(contextTokens)} tokens, under ${minLabel} (${formatTokens(minTokens)})`);
		}
		const check = checkCachedPath(ctx.sessionManager.getBranch(), ctx.model);
		if ("reason" in check) return skip(check.reason);
		trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens, t3UnloadInSeconds });
		expiryCompaction = true;
		stopTimer(ctx);
		expiryNotice = t3UnloadInSeconds === undefined
			? `Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`
			: `T3 Code stops this idle thread in ${t3UnloadInSeconds}s, before its cache expires. Compacting ${formatTokens(contextTokens)} tokens now, while the cache is warm.`;
		ctx.compact({
			onComplete: () => {
				expiryCompaction = false;
				expiryNotice = undefined;
			},
			onError: () => {
				expiryCompaction = false;
				expiryNotice = undefined;
				if (ctx.isIdle()) startTimer(ctx, false);
			},
		});
	};

	const startTimer = (ctx: ExtensionContext, compactAtExpiry = true) => {
		stopTimer(ctx);
		// A warmer's usage has no request-prefix identity, so it cannot extend this proof's lifetime.
		const readExpiry = () => captured?.cache.expiresAt;
		const firstExpiry = readExpiry();
		if (firstExpiry === undefined) return;
		let expiresAt = firstExpiry;
		let shown: string | undefined;
		let ticks = 0;
		let attempted = !compactAtExpiry;
		// Separate, so a process T3 kept alive past a skipped unload attempt still tries at expiry.
		let t3Attempted = !compactAtExpiry;
		// Only main T3 threads: subagents are skipped at the cache deadline anyway.
		const t3Deadline = () => (runsUnderT3() && subagent === false ? unloadCompactAt(expiresAt, idleSince) : undefined);
		const tick = () => {
			if (++ticks % 15 === 0 || expiresAt - Date.now() <= EXPIRY_LEAD_MS) expiresAt = readExpiry() ?? expiresAt;
			const remaining = expiresAt - Date.now();
			const text = formatRemaining(remaining);
			if (ctx.hasUI && text !== shown) {
				shown = text;
				ctx.ui.setStatus(STATUS_KEY, remaining <= WARNING_MS ? ctx.ui.theme.fg(remaining > 0 ? "warning" : "dim", text) : text);
			}
			if (remaining <= 0) {
				clearInterval(ticker);
				ticker = undefined;
			} else if (!attempted && remaining <= EXPIRY_LEAD_MS) {
				attempted = true;
				compactBeforeExpiry(ctx, remaining);
			} else if (!t3Attempted) {
				const compactAt = t3Deadline();
				if (compactAt !== undefined && Date.now() >= compactAt) {
					t3Attempted = true;
					compactBeforeExpiry(ctx, remaining, idleSince + T3_IDLE_UNLOAD_MS - Date.now());
				}
			}
		};
		ticker = setInterval(tick, 1000);
		ticker.unref();
		tick();
	};

	// context_with_system fires only for main-agent LLM calls, right before their payload.
	// Cache-warming replays and other extensions' one-off calls send a payload without it.
	pi.on("before_agent_start", (event) => {
		runPromptOptions = event.systemPromptOptions;
	});
	pi.on("context_with_system", (event, ctx) => {
		pendingTranscript = { messages: structuredClone(event.messages), inputEntryId: ctx.sessionManager.getLeafId() };
	});
	pi.on("before_provider_request", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;
		if (!ctx.model || !isPlainObject(event.payload)) return;
		const sharedKey = sharedPrefixKey(ctx.model, ctx.cwd);
		let payload = sharedKey ? withSharedPrefixCache(event.payload, sharedKey) : event.payload;
		if (isKimiOnMoonshot(ctx.model)) payload = withKimiLongCache(payload);
		if (transcript) {
			const key = messageArrayKey(payload);
			candidate = key ? { transcript: transcript.messages, inputEntryId: transcript.inputEntryId,
				prefix: { payload: structuredClone(payload), key }, model: ctx.model, at: Date.now(), systemPrompt: ctx.getSystemPrompt(),
				hiddenTools: hiddenTools(), identity: captureIdentity(ctx.model, pi.getThinkingLevel(), retention()) } : undefined;
		}
		return payload === event.payload ? undefined : payload;
	});
	pi.on("message_start", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;
		// The bridge never sends a payload, so its request is captured once its reply starts.
		if (transcript && event.message.role === "assistant" && ctx.model?.api === BRIDGE_API) candidate = {
			transcript: transcript.messages, inputEntryId: transcript.inputEntryId, model: ctx.model, at: Date.now(), systemPrompt: ctx.getSystemPrompt(),
			hiddenTools: hiddenTools(), identity: captureIdentity(ctx.model, pi.getThinkingLevel(), retention()),
		};
	});
	pi.on("turn_end", (event, ctx) => {
		const request = candidate;
		candidate = undefined;
		const message = event.message;
		if (!request || message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
		if (identityMismatch(request.identity, ctx.model, pi.getThinkingLevel(), retention()) ||
			message.provider !== request.model.provider || message.model !== request.model.id || message.api !== request.model.api) {
			forget(ctx, "the response used a different model or provider route");
			pi.appendEntry(CHECKPOINT_TYPE, { state: "unavailable", reason: missingCapture });
			return;
		}
		const entries = ctx.sessionManager.getBranch();
		const responseIndex = entries.findIndex((entry) => entry.id === event.messageEntryId);
		if (responseIndex < 0) return;
		const cache = cacheState(request.model, entries.slice(0, responseIndex + 1));
		// Publish only a successful request and its own cache usage, never an in-flight attempt.
		captured = { ...request, responseEntryId: event.messageEntryId, cache };
		if (request.prefix && "payload" in request.prefix) {
			pi.appendEntry(CHECKPOINT_TYPE, makeCheckpoint({ entries, inputEntryId: request.inputEntryId,
				responseEntryId: event.messageEntryId, sessionId: ctx.sessionManager.getSessionId(),
				transcript: request.transcript, systemPrompt: request.systemPrompt, hiddenTools: request.hiddenTools, payload: request.prefix.payload,
				model: request.model, identity: request.identity, at: request.at, cache }));
		}
	});
	pi.on("session_start", async (_event, ctx) => {
		// T3 Code runs subagents in RPC mode, which has a UI, so ask T3 for the thread's lineage. Subagents rarely
		// pause for more than five minutes, so they keep the short cache and its cheaper writes.
		subagent ??= (await isT3Subagent()) === true;
		// Providers read PI_CACHE_RETENTION on every request, so this runs before the session's first one.
		applyRetention(config.cacheRetention === "long", ctx.hasUI && !subagent);
		recover(ctx);
		idleSince = Date.now();
		startTimer(ctx);
	});
	pi.on("agent_start", (_event, ctx) => stopTimer(ctx));
	pi.on("agent_settled", (_event, ctx) => {
		idleSince = Date.now();
		startTimer(ctx);
	});
	pi.on("session_compact", (event, ctx) => {
		const entry = event.compactionEntry;
		const result = trace(ctx, {
			event: "result",
			trigger: compactionTrigger ?? event.reason,
			by: event.fromExtension ? "extension" : "pi",
			entryId: entry.id,
			tokensBefore: entry.tokensBefore,
			usage: entry.usage ? traceUsage(entry.usage) : undefined,
			summaryChars: entry.summary.length,
		});
		// T3 Code shows a notice only while the compaction's turn is open; it closes at compaction_end, after this.
		if (decision?.trigger === "expiry") notifyOutcome(ctx, decision);
		// Pi redraws the chat after this handler returns; appending now would put the card above the summary.
		const records = decision ? [decision, result] : [result];
		flushCard();
		if (ctx.hasUI) {
			pendingCard = records;
			cardTimer = setTimeout(flushCard, 0);
		} else showCard(records);
		decision = undefined;
		compactionTrigger = undefined;
		forget(ctx, "the conversation was compacted; waiting for its next successful request");
	});
	pi.on("session_compact_failed", (event, ctx) => {
		const failed = trace(ctx, { event: "failed", trigger: compactionTrigger ?? event.reason, aborted: event.aborted, error: event.errorMessage });
		if (decision) showCard(decision.outcome === "cancelled" && event.aborted ? [decision] : [decision, failed]);
		decision = undefined;
		compactionTrigger = undefined;
	});
	pi.on("model_select", (_event, ctx) => forget(ctx, "the selected model changed"));
	pi.on("session_tree", (_event, ctx) => {
		forget(ctx, "the active session branch changed");
		recover(ctx);
		startTimer(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		stopTimer(ctx);
		flushCard();
	});

	const checkCachedPath = (entries: SessionEntry[], model: Model<Api> | undefined): CachedPath | { reason: string } => {
		const request = captured;
		if (!request) return { reason: missingCapture };
		const changed = identityMismatch(request.identity, model, pi.getThinkingLevel(), retention());
		if (changed) return { reason: changed };
		const prefix = request.prefix;
		const trailing = trailingMessages(entries, request.transcript);
		if ("reason" in trailing) return { reason: `the conversation changed since the last request: ${trailing.reason}` };
		// A cold cache makes the full prompt cost more than Pi's compaction, which sends only the summarized messages.
		const cache = request.cache;
		if (!cache.cached) return { reason: "the last request did not use the prompt cache" };
		if (cache.expiresAt !== undefined && Date.now() >= cache.expiresAt) return { reason: "the prompt cache has expired" };
		return { request, prefix, trailing: trailing.messages, cache };
	};

	pi.on("session_before_compact", async (event, ctx) => {
		const fromExpiry = expiryCompaction;
		const trigger: Trigger = fromExpiry ? "expiry" : event.reason;
		compactionTrigger = trigger;
		const { preparation } = event;
		const record: CompactTrace = {
			event: "compact",
			trigger,
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none",
			outcome: "cached",
			tokensBefore: preparation.tokensBefore,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
		};
		const fallBack = (reason: string, mismatch?: PrefixMismatch) => {
			const diff = mismatch?.captured === undefined ? undefined : { captured: mismatch.captured, rebuilt: mismatch.rebuilt };
			decision = trace(ctx, { ...record, outcome: fromExpiry ? "cancelled" : "fallback", reason, mismatch: diff });
			if (!fromExpiry) return undefined;
			// Pi ends the compaction before session_compact_failed, too late for T3 Code to show a notice.
			notifyOutcome(ctx, decision);
			return { cancel: true };
		};
		if (event.reason === "overflow") return fallBack("the last request overflowed the context window");
		const check = checkCachedPath(event.branchEntries, ctx.model);
		if ("reason" in check) return fallBack(check.reason);
		const { request, prefix, trailing, cache } = check;
		const lastUsage = getLastAssistantUsage(event.branchEntries);
		record.lastRequest = {
			secondsAgo: Math.round((Date.now() - request.at) / 1000),
			messages: request.transcript.length,
			promptTokens: lastUsage && lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
			newMessages: trailing.length,
		};
		record.cache = {
			lifetimeSeconds: cache.lifetime && cache.lifetime.ms / 1000,
			source: cache.lifetime?.source,
			expiresInSeconds: cache.expiresAt === undefined ? undefined : Math.round((cache.expiresAt - Date.now()) / 1000),
		};

		// The summary must stop where the kept messages start; without text to point at, it would cover them too.
		const declared = withoutHiddenDeclarations([...request.transcript, ...trailing], new Set(request.hiddenTools));
		const conversation = projectSystemPrompt(declared, request.systemPrompt, request.transcript);
		const kept = keptStart(event.branchEntries, preparation.firstKeptEntryId, conversation);
		if (!kept) return fallBack("no kept message in the request has text to mark where the summary ends");
		const instruction: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: summaryInstruction(kept, event.customInstructions) }],
			timestamp: Date.now(),
		};

		let mismatch: PrefixMismatch | undefined;
		const thinkingLevel = pi.getThinkingLevel();
		const controller = new AbortController();
		const disableTools = prefix !== undefined && isOpenAiResponses(request.model);
		const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
		const sharedKey = prefix ? sharedPrefixKey(request.model, ctx.cwd) : undefined;
		const requestInfo = { thinking: thinkingLevel, bridgeFork: prefix === undefined, toolChoiceNone: disableTools, sharedPrefix: false };
		record.request = requestInfo;
		const started = Date.now();
		const sent = [...conversation, instruction];
		let response: AssistantMessage;
		// The bridge sends no payload to check, so its request starts here.
		if (fromExpiry && !prefix) announceExpiryCompaction(ctx);
		try {
			response = await ctx.modelRegistry
				.streamSimple(request.model, { messages: convertToLlm(sent) }, {
				reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
				maxTokens: Math.min(Math.floor(0.8 * preparation.settings.reserveTokens), request.model.maxTokens > 0 ? request.model.maxTokens : Infinity),
				sessionId: ctx.sessionManager.getSessionId(),
				signal: AbortSignal.any([event.signal, controller.signal]),
				...(disableTools ? { toolChoice: "none" as const } : {}),
				...(prefix
					? {
						onPayload: (params: unknown) => {
							const changed = identityMismatch(request.identity, ctx.model, pi.getThinkingLevel(), retention());
							if (changed) {
								mismatch = { reason: changed };
								throw new Error(PREFIX_MISMATCH);
							}
							if (cache.expiresAt !== undefined && Date.now() >= cache.expiresAt) {
								mismatch = { reason: "the prompt cache expired before the summary request was sent" };
								throw new Error(PREFIX_MISMATCH);
							}
							const built = summaryPayload(params, prefix, sharedKey, cacheNeutral);
							requestInfo.sharedPrefix = built.sharedPrefix;
							if ("reason" in built) {
								mismatch = built;
								throw new Error(PREFIX_MISMATCH);
							}
							if (fromExpiry) announceExpiryCompaction(ctx);
							return built.payload;
						},
					}
					: { headers: { [FORK_REQUEST_HEADER]: "1" }, cacheRetention: "none" as const }),
				})
				.result();
		} catch (error) {
			return fallBack(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		// A bridge query that called a tool waits for the result until aborted.
		if (response.stopReason === "toolUse") controller.abort();
		const summary = contentText(response.content).trim();
		record.response = {
			stopReason: response.stopReason,
			seconds: (Date.now() - started) / 1000,
			usage: traceUsage(response.usage),
			summaryChars: summary.length,
			error: mismatch ? undefined : response.errorMessage,
		};

		if (response.stopReason === "aborted") {
			decision = trace(ctx, { ...record, outcome: "cancelled", reason: "the compaction was aborted" });
			return { cancel: true };
		}
		if (mismatch) return fallBack(mismatch.reason, mismatch);
		if (response.stopReason === "error") return fallBack(response.errorMessage ?? "the summary request failed");
		if (response.stopReason === "length") return fallBack("the summary hit the output limit");
		if (response.stopReason === "toolUse") return fallBack("the model called a tool instead of writing the summary");
		if (!summary) return fallBack("the model returned no summary text");

		const checkpoint = checkpointSummary(summary, preparation.fileOps, getLatestCompactionEntry(event.branchEntries)?.details);
		const promptTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
		if (promptTokens > 0) {
			const piInput = piCompactionInput(preparation, sent, promptTokens);
			const piUsage: Usage = { ...response.usage, input: piInput, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: { ...response.usage.cost } };
			record.piEstimate = { input: piInput, cost: calculateCost(request.model, piUsage).total };
		}
		decision = trace(ctx, record);

		return {
			compaction: {
				summary: checkpoint.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: response.usage,
				details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
			},
		};
	});

	pi.registerCommand("cached-compaction", {
		description: "Show the prompt cache state and this session's compaction log; `cache-flag` turns on OpenAI's cache options for GPT on opencode-go",
		handler: async (args, ctx) => {
			const flagless = ctx.modelRegistry.getAll().filter((m) => m.provider === "opencode-go" && m.api === "openai-responses" &&
				!("supportsExplicitPromptCacheMode" in (m.compat ?? {})) && hasExplicitPromptCache(ctx.modelRegistry.find("openai", m.id) ?? m)).map((m) => m.id);
			if (args.trim() === "cache-flag") {
				if (flagless.length === 0) return ctx.ui.notify("Every opencode-go model that supports OpenAI's cache options already has the flag.", "info");
				const path = join(getAgentDir(), "models.json");
				let file;
				try {
					file = JSON.parse(existsSync(path) ? readFileSync(path, "utf8") : "{}");
				} catch {
					return ctx.ui.notify(`${path} has comments or isn't valid JSON, so add the flag by hand as the README shows.`, "error");
				}
				const overrides = ((file.providers ??= {})["opencode-go"] ??= {}).modelOverrides ??= {};
				for (const id of flagless) ((overrides[id] ??= {}).compat ??= {}).supportsExplicitPromptCacheMode = true;
				writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
				await ctx.modelRegistry.refresh({ providers: ["opencode-go"], allowNetwork: false });
				// setModel resets the thinking level.
				const current = ctx.model?.provider === "opencode-go" && flagless.includes(ctx.model.id) ? ctx.modelRegistry.find("opencode-go", ctx.model.id) : undefined;
				const level = pi.getThinkingLevel();
				if (current && (await pi.setModel(current))) pi.setThinkingLevel(level);
				return ctx.ui.notify(`Turned on OpenAI's cache options in ${path} for opencode-go/${flagless.join(", opencode-go/")}.`, "info");
			}
			const entries = ctx.sessionManager.getBranch();
			const model = ctx.model;
			const state = model && cacheState(model, entries);
			let cache = "lifetime unknown, so no countdown";
			if (model?.provider === "opencode-go" && flagless.includes(model.id)) cache += "; run /cached-compaction cache-flag to get one";
			if (state?.lifetime) {
				let left = state.replied ? "the last request did not use the prompt cache" : "no request since the session started or compacted";
				if (state.expiresAt !== undefined) left = state.expiresAt > Date.now() ? `${formatRemaining(state.expiresAt - Date.now())} left` : "expired";
				cache = `${left} (lifetime ${formatDuration(state.lifetime.ms)}, ${state.lifetime.source})`;
			}
			const check = checkCachedPath(entries, model);
			const next = "reason" in check
				? `Pi's compaction, because ${check.reason}`
				: `cached path; last request ${formatDuration(Date.now() - check.request.at)} ago with ${check.request.transcript.length} messages, ${check.trailing.length} since. The request prefix is checked when it runs.`;
			let log: string[];
			try {
				const records = readTraces(ctx.sessionManager.getSessionId(), 12);
				const lines = records.flatMap((record) => {
					const versus = record.event === "compact" ? comparison(record) : undefined;
					return versus ? [describeTrace(record), `         ${versus.text}`] : [describeTrace(record)];
				});
				log = records.length > 0 ? ["This session:", ...lines] : ["Nothing logged for this session yet."];
			} catch (error) {
				log = [`Could not read the log: ${error instanceof Error ? error.message : String(error)}`];
			}
			ctx.ui.notify(
				[
					`pi-cached-compaction · ${model ? `${model.provider}/${model.id}` : "no model"}`,
					`cache: ${cache}`,
					`next compaction: ${next}`,
					`before expiry: ${config.compactBeforeExpiry ? `on, from ${formatTokens(config.minContextTokens)} tokens of context${runsUnderT3() && subagent === false ? `, or ${formatTokens(config.t3UnloadMinContextTokens)} before T3 Code stops an idle thread at ${T3_IDLE_UNLOAD_MS / 60_000} min` : ""}` : "off"} · retention ${model?.api === BRIDGE_API ? "set by Claude Code" : (process.env.PI_CACHE_RETENTION ?? "short")}`,
					`log: ${TRACE_PATH_LABEL}`,
					"",
					...log,
				].join("\n"),
				"info",
			);
		},
	});
}
