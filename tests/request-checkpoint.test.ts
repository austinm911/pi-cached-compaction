import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentSystemMessage, getSystemMessageText, Type, type Api, type AssistantMessage, type Model, type Tool } from "@earendil-works/pi-ai";
import { buildSessionProjection, parseSessionEntries, type CustomEntry, type SessionEntry, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { cacheState } from "../cache-state.ts";
import { digestPrefix, projectSystemPrompt, summaryPayload } from "../cached-request.ts";
import { CHECKPOINT_TYPE, captureIdentity, identityMismatch, makeCheckpoint, restoreCheckpoint } from "../request-checkpoint.ts";

const now = 100_000;
const expiresAt = 3_700_000;
const model: Model<Api> = {
	provider: "anthropic", id: "test", name: "Test model", api: "anthropic-messages",
	baseUrl: "https://provider.invalid", reasoning: false, input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
	contextWindow: 200_000, maxTokens: 8_192, promptCache: { short: 300, long: 3_600 },
};
const lookup: Tool = { name: "lookup", description: "Look up a value.", parameters: Type.Object({ key: Type.String() }) };
const system: SessionMessageEntry = {
	type: "message", id: "s", parentId: null, timestamp: new Date(1).toISOString(),
	message: { role: "system", content: "fixture", toolsAdded: [lookup], timestamp: 1 },
};
const user: SessionMessageEntry = {
	type: "message", id: "u", parentId: "s", timestamp: new Date(2).toISOString(),
	message: { role: "user", content: "hello", timestamp: 2 },
};
const assistant: SessionMessageEntry = {
	type: "message", id: "a", parentId: "u", timestamp: new Date(now).toISOString(),
	message: {
		role: "assistant", provider: model.provider, model: model.id, api: model.api,
		content: [{ type: "text", text: "response" }], stopReason: "stop", timestamp: now,
		usage: {
			input: 1, output: 1, cacheRead: 100, cacheWrite: 100, cacheWrite1h: 100, totalTokens: 202,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	},
};
const payload = {
	model: "test", system: [{ type: "text", text: "fixture" }],
	messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
};
const instruction = { role: "user", content: [{ type: "text", text: "Write the checkpoint summary." }] };
const neutral = new Set<string>();
const failedReasons = ["error", "aborted"] satisfies AssistantMessage["stopReason"][];

function checkpointEntry(data: unknown, parentId = "a"): CustomEntry {
	return { type: "custom", id: "cp", parentId, timestamp: new Date(now + 1).toISOString(), customType: CHECKPOINT_TYPE, data };
}

function captureInput(overrides: Partial<Parameters<typeof makeCheckpoint>[0]> = {}) {
	const entries: SessionEntry[] = [system, user, assistant];
	const transcript = buildSessionProjection(entries, "u").messages;
	const current = getCurrentSystemMessage(transcript);
	assert.ok(current);
	return {
		entries, transcript, inputEntryId: "u", responseEntryId: "a", sessionId: "session-test",
		systemPrompt: getSystemMessageText(current), hiddenTools: [], payload, model, identity: captureIdentity(model, "off", "long"),
		at: now, cache: cacheState(model, entries), ...overrides,
	} satisfies Parameters<typeof makeCheckpoint>[0];
}

function fixture(overrides: Partial<Parameters<typeof makeCheckpoint>[0]> = {}) {
	const input = captureInput(overrides);
	const data = makeCheckpoint(input);
	assert.ok(data.state === "ready", data.state === "unavailable" ? data.reason : "checkpoint should be ready");
	const entries: SessionEntry[] = [...input.entries, checkpointEntry(data)];
	const restore = {
		entries, sessionId: input.sessionId, model: input.model, thinking: input.identity.thinking, retention: input.identity.retention, now,
	} satisfies Parameters<typeof restoreCheckpoint>[0];
	return { input, data, entries, restore };
}

function restoredRequest(input: Parameters<typeof restoreCheckpoint>[0]) {
	const restored = restoreCheckpoint(input);
	assert.ok(restored.request, restored.reason ?? "checkpoint should restore");
	return restored.request;
}

function assertRejected(input: Parameters<typeof restoreCheckpoint>[0]) {
	const restored = restoreCheckpoint(input);
	assert.equal(restored.request, undefined, "checkpoint must fail closed");
	assert.ok(typeof restored.reason === "string" && restored.reason.length > 0);
}

function summaryParams() {
	return { ...payload, max_tokens: 2_000, messages: [...payload.messages, { role: "assistant", content: [{ type: "text", text: "response" }] }, instruction] };
}

test("a JSON-persisted checkpoint restores a verified prefix without duplicating request input", () => {
	const f = fixture();
	const serialized = JSON.stringify(f.data);
	const data: unknown = JSON.parse(serialized);
	assert.deepEqual(data, f.data);
	const entries = parseSessionEntries([...f.input.entries, checkpointEntry(data)].map((entry) => JSON.stringify(entry)).join("\n"))
		.filter((entry) => entry.type !== "session");
	assert.deepEqual(entries, f.entries);
	const request = restoredRequest({ ...f.restore, entries });
	assert.deepEqual(request.transcript, f.input.transcript);
	assert.equal(request.systemPrompt, "fixture");
	assert.equal(request.inputEntryId, "u");
	assert.equal(request.responseEntryId, "a");
	assert.equal(request.at, now);
	assert.deepEqual(request.cache, { cached: true, replied: true, lifetime: { ms: 3_600_000, source: "declared by the model" }, expiresAt });
	assert.equal("payload" in request.prefix, false);
	assert.equal("messages" in f.data, false);
	assert.equal("payload" in f.data, false);
	assert.equal("transcript" in f.data, false);
	assert.equal("input" in f.data, false);
	for (const raw of ["hello", "fixture", "Look up a value.", "response"]) assert.equal(serialized.includes(JSON.stringify(raw)), false, `checkpoint duplicated ${raw}`);
	assert.deepEqual(f.data.promptPatch, { start: "fixture".length, remove: 0, insert: "" });
	const params = summaryParams();
	const built = summaryPayload(params, request.prefix, undefined, neutral);
	assert.ok("payload" in built);
	assert.deepEqual(built.payload, params);
	assert.equal(built.sharedPrefix, false);
});

for (const [name, changed] of Object.entries({
	user: { ...summaryParams(), messages: [{ role: "user", content: [{ type: "text", text: "changed" }] }, instruction] },
	system: { ...summaryParams(), system: [{ type: "text", text: "different prompt" }] },
	tool: { ...summaryParams(), tools: [{ name: "lookup", description: "Changed lookup.", input_schema: { type: "object" } }] },
})) {
	test(`a restored digest rejects a modified ${name} prefix in summaryPayload`, () => {
		const f = fixture();
		const request = restoredRequest(f.restore);
		assert.ok("reason" in summaryPayload(changed, request.prefix, undefined, neutral));
	});
}

test("a checkpoint restores the tools Pi hid from the request, and one written before they were tracked restores none", () => {
	const f = fixture({ hiddenTools: ["lookup"] });
	assert.deepEqual(restoredRequest(f.restore).hiddenTools, ["lookup"]);
	const { hiddenTools: _, ...older } = f.data;
	assert.deepEqual(restoredRequest({ ...f.restore, entries: [...f.input.entries, checkpointEntry(older)] }).hiddenTools, []);
	assertRejected({ ...f.restore, entries: [...f.input.entries, checkpointEntry({ ...f.data, hiddenTools: [1] })] });
});

test("a changed tool definition is rejected even when the tool name stays the same", () => {
	const tools = [{ name: "lookup", description: "Look up a value.", input_schema: { type: "object" } }];
	const f = fixture({ payload: { ...payload, tools } });
	const request = restoredRequest(f.restore);
	const changed = { ...summaryParams(), tools: [{ ...tools[0], description: "Different behavior." }] };
	assert.ok("reason" in summaryPayload(changed, request.prefix, undefined, neutral));
});

test("identity checks detect settings changes after recovery, including mutable route headers", () => {
	const mutable = { ...model, headers: { "x-tenant-route": "account-a" } };
	const snapshot = captureIdentity(mutable, "off", "long");
	assert.equal(identityMismatch(snapshot, mutable, "off", "long"), undefined);
	assert.ok(identityMismatch(snapshot, mutable, "off", "short"));
	assert.ok(identityMismatch(snapshot, mutable, "high", "long"));
	mutable.headers["x-tenant-route"] = "account-b";
	assert.ok(identityMismatch(snapshot, mutable, "off", "long"));
});

const incompatible: Record<string, Partial<Parameters<typeof restoreCheckpoint>[0]>> = {
	expired: { now: expiresAt },
	"after expiry": { now: expiresAt + 1 },
	"missing model": { model: undefined },
	model: { model: { ...model, id: "other-model" } },
	provider: { model: { ...model, provider: "other-provider" } },
	API: { model: { ...model, api: "openai-responses" } },
	baseUrl: { model: { ...model, baseUrl: "https://other.invalid" } },
	headers: { model: { ...model, headers: { "x-tenant-route": "different" } } },
	compat: { model: { ...model, compat: { supportsLongCacheRetention: false } } },
	reasoning: { model: { ...model, reasoning: true } },
	"thinking map": { model: { ...model, thinkingLevelMap: { high: "max" } } },
	"declared cache lifetime": { model: { ...model, promptCache: { short: 300, long: 7_200 } } },
	thinking: { thinking: "high" },
	retention: { retention: "short" },
	sessionId: { sessionId: "other-session" },
};
for (const [name, change] of Object.entries(incompatible)) {
	test(`restore rejects ${name}`, () => {
		const f = fixture();
		assertRejected({ ...f.restore, ...change });
	});
}

test("the recovered cache is usable immediately before its exact expiry", () => {
	const f = fixture();
	assert.equal(restoredRequest({ ...f.restore, now: expiresAt - 1 }).cache.expiresAt, expiresAt);
});

for (const stopReason of failedReasons) {
	test(`restore rejects an ${stopReason} response despite reported cache usage`, () => {
		const f = fixture();
		assert.ok(assistant.message.role === "assistant");
		const response: SessionMessageEntry = { ...assistant, message: { ...assistant.message, stopReason } };
		assertRejected({ ...f.restore, entries: [system, user, response, checkpointEntry(f.data)] });
	});
}
for (const [name, change] of Object.entries({ model: { model: "other-model" }, provider: { provider: "other-provider" }, API: { api: "openai-responses" } })) {
	test(`restore rejects a response with a mismatched ${name}`, () => {
		const f = fixture();
		assert.ok(assistant.message.role === "assistant");
		const response: SessionMessageEntry = { ...assistant, message: { ...assistant.message, ...change } };
		assertRejected({ ...f.restore, entries: [system, user, response, checkpointEntry(f.data)] });
	});
}

test("restore rejects a response without cache usage", () => {
	const f = fixture();
	assert.ok(assistant.message.role === "assistant");
	const response: SessionMessageEntry = { ...assistant, message: { ...assistant.message, usage: { ...assistant.message.usage, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } } };
	assertRejected({ ...f.restore, entries: [system, user, response, checkpointEntry(f.data)] });
});

test("restore rejects a missing response boundary", () => {
	const f = fixture();
	assertRejected({ ...f.restore, entries: [system, user, assistant, checkpointEntry({ ...f.data, responseEntryId: "missing" })] });
});

test("a branch that did not receive the successful response cannot restore its checkpoint", () => {
	const f = fixture();
	assertRejected({ ...f.restore, entries: [system, user, checkpointEntry(f.data, "u")] });
});

test("compaction after a checkpoint invalidates recovery", () => {
	const f = fixture();
	const compaction: SessionEntry = {
		type: "compaction", id: "compact", parentId: "cp", timestamp: new Date(now + 2).toISOString(),
		summary: "Earlier context.", firstKeptEntryId: "u", tokensBefore: 202,
	};
	assertRejected({ ...f.restore, entries: [...f.entries, compaction] });
});

for (const [name, value] of Object.entries({
	user: { ...user, message: { role: "user", content: "edited hello", timestamp: 2 } } satisfies SessionMessageEntry,
	system: { ...system, message: { role: "system", content: "edited fixture", toolsAdded: [lookup], timestamp: 1 } } satisfies SessionMessageEntry,
	tools: { ...system, message: { role: "system", content: "fixture", toolsAdded: [{ ...lookup, description: "Changed definition." }], timestamp: 1 } } satisfies SessionMessageEntry,
})) {
	test(`restore rejects persisted ${name} input changes`, () => {
		const f = fixture();
		assertRejected({ ...f.restore, entries: f.entries.map((entry) => entry.id === value.id ? value : entry) });
	});
}

test("a forced prompt is reconstructed from its stored patch", () => {
	const forced = "fixture\nForced task instructions.";
	const f = fixture({ systemPrompt: forced });
	assert.deepEqual(f.data.promptPatch, { start: "fixture".length, remove: 0, insert: "\nForced task instructions." });
	const request = restoredRequest(f.restore);
	assert.equal(request.systemPrompt, forced);
	assert.deepEqual(projectSystemPrompt(request.transcript, request.systemPrompt), projectSystemPrompt(f.input.transcript, forced));
	const forcedPayload = { ...payload, system: [{ type: "text", text: forced }] };
	const forcedFixture = fixture({ systemPrompt: forced, payload: forcedPayload });
	const forcedRequest = restoredRequest(forcedFixture.restore);
	assert.ok("payload" in summaryPayload({ ...summaryParams(), system: forcedPayload.system }, forcedRequest.prefix, undefined, neutral));
	assert.ok("reason" in summaryPayload(summaryParams(), forcedRequest.prefix, undefined, neutral));
});

test("a request-local transformation of canonical input makes its checkpoint unavailable", () => {
	const input = captureInput();
	const transformed = input.transcript.map((message) => message.role === "user" ? { ...message, content: "transformed before capture" } : message);
	const data = makeCheckpoint({ ...input, transcript: transformed });
	assert.equal(data.state, "unavailable");
	assertRejected({ ...fixture().restore, entries: [...input.entries, checkpointEntry(data)] });
});

test("a restored priority service tier is preserved but a conflicting tier is rejected", () => {
	const f = fixture({ payload: { ...payload, service_tier: "priority" } });
	assert.equal(f.data.serviceTier, "priority");
	const request = restoredRequest(f.restore);
	const built = summaryPayload(summaryParams(), request.prefix, undefined, neutral);
	assert.ok("payload" in built);
	assert.equal(built.payload.service_tier, "priority");
	assert.ok("payload" in summaryPayload({ ...summaryParams(), service_tier: "priority" }, request.prefix, undefined, neutral));
	assert.ok("reason" in summaryPayload({ ...summaryParams(), service_tier: "default" }, request.prefix, undefined, neutral));
});

for (const [name, trailing] of Object.entries({
	"system instructions with effort": { role: "system", content: [{ type: "text", text: "Meaningful trailing instructions." }], output_config: { effort: "high" } },
	"native tool additions": { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "lookup", description: "Look up a value.", input_schema: { type: "object" } } } }] },
	"tool-addition metadata with effort": { role: "system", content: [], toolsAdded: [lookup], output_config: { effort: "high" } },
})) {
	test(`digestPrefix retains meaningful trailing ${name}`, () => {
		const original = { ...payload, messages: [...payload.messages, trailing] };
		const digest = digestPrefix(original, "messages", neutral);
		assert.ok(digest);
		assert.equal(digest.count, original.messages.length);
		const prefix = { key: "messages", digest };
		assert.ok("reason" in summaryPayload({ ...payload, messages: [...payload.messages, instruction] }, prefix, undefined, neutral));
		assert.ok("payload" in summaryPayload({ ...payload, messages: [...original.messages, instruction] }, prefix, undefined, neutral));
	});
}

test("a known empty effort marker can move after the appended summary instruction", () => {
	const effort = { role: "system", content: [], output_config: { effort: "high" } };
	const digest = digestPrefix({ ...payload, messages: [...payload.messages, effort] }, "messages", neutral);
	assert.ok(digest);
	assert.equal(digest.count, payload.messages.length);
	assert.deepEqual(digest, digestPrefix(payload, "messages", neutral));
	assert.ok("payload" in summaryPayload({ ...payload, messages: [...payload.messages, instruction, effort] }, { key: "messages", digest }, undefined, neutral));
});

for (const [name, mutate] of Object.entries({
	"unknown version": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, version: 2 }),
	"unknown state": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, state: "mystery" }),
	"negative expiry": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, expiresAt: -1 }),
	"invalid digest": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, digest: { ...data.digest, fields: { model: 1 } } }),
	"invalid digest count": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, digest: { ...data.digest, count: "one" } }),
	"invalid patch": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, promptPatch: { start: -1, remove: 0, insert: "" } }),
	"out-of-bounds patch": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, promptPatch: { start: 1_000, remove: 0, insert: "" } }),
	"invalid lifetime": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, lifetime: { ms: "3600000", source: "fixture" } }),
	"invalid service tier": (data: ReturnType<typeof fixture>["data"]) => ({ ...data, serviceTier: 7 }),
})) {
	test(`restore rejects malformed checkpoint data: ${name}`, () => {
		const f = fixture();
		assertRejected({ ...f.restore, entries: [...f.input.entries, checkpointEntry(mutate(f.data))] });
	});
}
for (const data of [undefined, null, [], "checkpoint", {}, { state: "ready", version: 1 }]) {
	test(`restore rejects incomplete checkpoint data ${JSON.stringify(data)}`, () => {
		const f = fixture();
		assertRejected({ ...f.restore, entries: [...f.input.entries, checkpointEntry(data)] });
	});
}

test("cacheState ignores a different model's cache tier and refresh time", () => {
	assert.ok(assistant.message.role === "assistant");
	const other: SessionMessageEntry = {
		...assistant, id: "other", parentId: "a", timestamp: new Date(now + 5_000).toISOString(),
		message: { ...assistant.message, model: "different-model", timestamp: now + 5_000, usage: { ...assistant.message.usage, cacheWrite1h: 0 } },
	};
	assert.deepEqual(cacheState(model, [system, user, assistant, other]), cacheState(model, [system, user, assistant]));
	assert.equal(cacheState(model, [other]).replied, false);
	assert.equal(cacheState(model, [other]).cached, false);
	assert.equal(cacheState(model, [other]).expiresAt, undefined);
});
for (const stopReason of failedReasons) {
	test(`cacheState ignores an ${stopReason} response's reported TTL and refresh time`, () => {
		assert.ok(assistant.message.role === "assistant");
		const failed: SessionMessageEntry = {
			...assistant, id: "failed", parentId: "a", timestamp: new Date(now + 5_000).toISOString(),
			message: { ...assistant.message, stopReason, timestamp: now + 5_000, usage: { ...assistant.message.usage, cacheWrite1h: 0 } },
		};
		assert.deepEqual(cacheState(model, [assistant, failed]), cacheState(model, [assistant]));
		const undeclared = { ...model, promptCache: undefined };
		assert.equal(cacheState(undeclared, [failed]).lifetime, undefined);
		assert.equal(cacheState(undeclared, [failed]).cached, false);
		assert.equal(cacheState(undeclared, [failed]).replied, false);
	});
}
