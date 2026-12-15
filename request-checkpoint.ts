import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, getSystemMessageText, type Api, type Model } from "@earendil-works/pi-ai";
import { buildSessionProjection, VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { digestPrefix, hashValue, isPlainObject, messageArrayKey, type Payload, type PrefixDigest } from "./cached-request.ts";
import type { CacheState } from "./cache-state.ts";

export const CHECKPOINT_TYPE = "cached-compaction-request-v1";

export function modelIdentity(model: Model<Api>): string {
	return hashValue({ version: VERSION, provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl,
		compat: model.compat, headers: model.headers, reasoning: model.reasoning, thinkingLevelMap: model.thinkingLevelMap, promptCache: model.promptCache });
}

export function captureIdentity(model: Model<Api>, thinking: string, retention: string) {
	return { modelIdentity: modelIdentity(model), thinking, retention };
}

export function identityMismatch(identity: ReturnType<typeof captureIdentity>, model: Model<Api> | undefined, thinking: string, retention: string): string | undefined {
	if (!model || identity.modelIdentity !== modelIdentity(model)) return "the request model, route or serializer changed";
	if (identity.thinking !== thinking || identity.retention !== retention) return "the request thinking level or cache retention changed";
	return undefined;
}

function transcriptPrompt(messages: AgentMessage[]): string {
	const system = getCurrentSystemMessage(messages);
	return system ? getSystemMessageText(system) : "";
}

/** Forced prompts are not persisted by Pi. Store only their difference from the existing prompt. */
function promptPatch(before: string, after: string) {
	let start = 0;
	while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
	let tail = 0;
	while (tail < Math.min(before.length, after.length) - start && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
	return { start, remove: before.length - start - tail, insert: after.slice(start, after.length - tail) };
}

export function makeCheckpoint(input: {
	entries: SessionEntry[]; inputEntryId: string | null; responseEntryId: string; sessionId: string;
	transcript: AgentMessage[]; systemPrompt: string; hiddenTools: string[]; payload: Payload; model: Model<Api>;
	identity: ReturnType<typeof captureIdentity>; at: number; cache: CacheState;
}) {
	const unavailable = (reason: string) => ({ state: "unavailable" as const, reason });
	if (input.identity.modelIdentity !== modelIdentity(input.model)) return unavailable("the model route changed while the request was in flight");
	if (!input.inputEntryId) return unavailable("the request has no persisted input boundary");
	if (!input.cache.cached || !input.cache.lifetime || input.cache.expiresAt === undefined) return unavailable("the successful request has no known warm-cache lifetime");
	const canonical = buildSessionProjection(input.entries, input.inputEntryId).messages;
	if (hashValue(canonical) !== hashValue(input.transcript)) return unavailable("request-local context changes cannot be reconstructed from session entries");
	const key = messageArrayKey(input.payload);
	if (!key) return unavailable("this provider has no supported serialized message array");
	const neutral = new Set(input.model.provider === "openai" && input.model.api === "openai-responses" ? ["tool_choice"] : []);
	const digest = digestPrefix(input.payload, key, neutral);
	if (!digest) return unavailable("this provider has no supported serialized message array");
	return {
		state: "ready" as const, version: 1 as const, sessionId: input.sessionId,
		inputEntryId: input.inputEntryId, responseEntryId: input.responseEntryId,
		...input.identity,
		at: input.at, expiresAt: input.cache.expiresAt, lifetime: input.cache.lifetime,
		transcriptHash: hashValue(canonical), promptPatch: promptPatch(transcriptPrompt(canonical), input.systemPrompt),
		hiddenTools: input.hiddenTools, key, digest,
		...(typeof input.payload.service_tier === "string" ? { serviceTier: input.payload.service_tier } : {}),
	};
}

function nonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseDigest(value: unknown): PrefixDigest | undefined {
	if (!isPlainObject(value) || !isPlainObject(value.fields) || typeof value.messagesHash !== "string" || !nonnegativeInteger(value.count)) return undefined;
	const fields: Record<string, string> = {};
	for (const [key, field] of Object.entries(value.fields)) {
		if (typeof field !== "string") return undefined;
		fields[key] = field;
	}
	return { fields, count: value.count, messagesHash: value.messagesHash };
}

function parseCheckpoint(value: unknown) {
	if (!isPlainObject(value)) return undefined;
	if (value.state === "unavailable" && typeof value.reason === "string") return { state: "unavailable" as const, reason: value.reason };
	if (value.state !== "ready" || value.version !== 1 || typeof value.sessionId !== "string" ||
		typeof value.inputEntryId !== "string" || typeof value.responseEntryId !== "string" ||
		typeof value.modelIdentity !== "string" || typeof value.thinking !== "string" || typeof value.retention !== "string" ||
		typeof value.transcriptHash !== "string" || typeof value.key !== "string" ||
		!nonnegativeInteger(value.at) || !nonnegativeInteger(value.expiresAt) ||
		!isPlainObject(value.lifetime) || !nonnegativeInteger(value.lifetime.ms) || typeof value.lifetime.source !== "string" ||
		!isPlainObject(value.promptPatch) || !nonnegativeInteger(value.promptPatch.start) || !nonnegativeInteger(value.promptPatch.remove) || typeof value.promptPatch.insert !== "string" ||
		(value.serviceTier !== undefined && typeof value.serviceTier !== "string")) return undefined;
	// Checkpoints written before hidden declarations were tracked have none.
	const hiddenTools = value.hiddenTools ?? [];
	if (!isStringArray(hiddenTools)) return undefined;
	const digest = parseDigest(value.digest);
	if (!digest) return undefined;
	return {
		state: "ready" as const, sessionId: value.sessionId, inputEntryId: value.inputEntryId, responseEntryId: value.responseEntryId,
		modelIdentity: value.modelIdentity, thinking: value.thinking, retention: value.retention, at: value.at,
		expiresAt: value.expiresAt, lifetime: { ms: value.lifetime.ms, source: value.lifetime.source },
		transcriptHash: value.transcriptHash, key: value.key, digest, serviceTier: value.serviceTier, hiddenTools,
		promptPatch: { start: value.promptPatch.start, remove: value.promptPatch.remove, insert: value.promptPatch.insert },
	};
}

export function restoreCheckpoint(input: {
	entries: SessionEntry[]; sessionId: string; model: Model<Api> | undefined; thinking: string; retention: string; now?: number;
}) {
	const entry = input.entries.findLast((entry) => entry.type === "compaction" || (entry.type === "custom" && entry.customType === CHECKPOINT_TYPE));
	if (!entry || entry.type !== "custom") return { reason: "no verified request checkpoint since startup or compaction" };
	const saved = parseCheckpoint(entry.data);
	if (!saved) return { reason: "the request checkpoint is invalid or from an unsupported version" };
	if (saved.state === "unavailable") return { reason: saved.reason };
	const model = input.model;
	if (!model || saved.sessionId !== input.sessionId || saved.modelIdentity !== modelIdentity(model)) return { reason: "the checkpoint session, model, route or serializer changed" };
	if (saved.thinking !== input.thinking || saved.retention !== input.retention) return { reason: "the checkpoint thinking level or cache retention changed" };
	if ((input.now ?? Date.now()) >= saved.expiresAt) return { reason: "the recovered prompt cache has expired" };
	const boundaryIndex = input.entries.findIndex((entry) => entry.id === saved.inputEntryId);
	const responseIndex = input.entries.findIndex((entry) => entry.id === saved.responseEntryId);
	const response = input.entries[responseIndex];
	if (boundaryIndex < 0 || responseIndex <= boundaryIndex || response?.type !== "message" || response.message.role !== "assistant" ||
		response.message.stopReason === "error" || response.message.stopReason === "aborted" ||
		response.message.provider !== model.provider || response.message.model !== model.id || response.message.api !== model.api ||
		response.message.usage.cacheRead + response.message.usage.cacheWrite <= 0) return { reason: "the checkpoint has no matching successful response on this branch" };
	const transcript = buildSessionProjection(input.entries, saved.inputEntryId).messages;
	if (hashValue(transcript) !== saved.transcriptHash) return { reason: "the checkpoint input context changed" };
	const prompt = transcriptPrompt(transcript);
	const patch = saved.promptPatch;
	if (patch.start + patch.remove > prompt.length) return { reason: "the checkpoint prompt reconstruction is invalid" };
	return {
		request: {
			transcript, systemPrompt: prompt.slice(0, patch.start) + patch.insert + prompt.slice(patch.start + patch.remove),
			hiddenTools: saved.hiddenTools, model, at: saved.at, inputEntryId: saved.inputEntryId, responseEntryId: saved.responseEntryId,
			identity: { modelIdentity: saved.modelIdentity, thinking: saved.thinking, retention: saved.retention },
			prefix: { key: saved.key, digest: saved.digest, ...(saved.serviceTier === undefined ? {} : { serviceTier: saved.serviceTier }) },
			cache: { cached: true, replied: true, lifetime: saved.lifetime, expiresAt: saved.expiresAt },
		},
	};
}
