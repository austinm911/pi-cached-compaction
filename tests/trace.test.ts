import assert from "node:assert/strict";
import test from "node:test";
import { compactionNotice, comparison, type CompactTrace, type TraceUsage } from "../trace.ts";

const cached = (usage: Partial<TraceUsage>, piEstimate: CompactTrace["piEstimate"]): CompactTrace => ({
	event: "compact",
	trigger: "manual",
	model: "m",
	outcome: "cached",
	tokensBefore: 0,
	cwd: "/",
	response: { stopReason: "stop", seconds: 1, summaryChars: 1, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, ...usage } },
	piEstimate,
});

test("the card compares a cached compaction with Pi's: by cost when the model has prices, else by tokens not read from the cache", () => {
	assert.equal(
		comparison(cached({ cost: 0.061 }, { input: 186_000, cost: 0.47 }))?.text,
		"vs Pi's compaction: 87% less, $0.061 instead of ~$0.47 (it sends ~186k tokens, none from cache)",
	);
	assert.equal(
		comparison(cached({ input: 2, cacheRead: 39_559, cacheWrite: 457_879 }, { input: 186_000, cost: 0 }))?.text,
		"vs Pi's compaction: 2.5× as much, 458k tokens not from cache instead of ~186k",
	);
});

test("a compaction that missed the cache warns whatever started it, and a hit reports only before expiry", () => {
	const missed = cached({ input: 4, cacheRead: 60_174, cacheWrite: 306_210, cost: 2.56 }, undefined);
	const hit = cached({ input: 4, cacheRead: 374_375, cacheWrite: 2_557 }, undefined);
	for (const trigger of ["manual", "threshold", "expiry"] as const) {
		const notice = compactionNotice({ ...missed, trigger });
		assert.equal(notice?.type, "warning");
		assert.match(notice.message, /missed the prompt cache: 16% read from cache, \$2\.6\./);
	}
	assert.equal(compactionNotice({ ...hit, trigger: "threshold" }), undefined);
	assert.equal(compactionNotice({ ...hit, trigger: "expiry" })?.type, "info");
});

test("a summary request that differs from the cached one warns, and an ordinary fallback outside expiry stays quiet", () => {
	const fallback: CompactTrace = { event: "compact", trigger: "threshold", model: "m", outcome: "fallback", reason: "the prompt cache has expired", tokensBefore: 0, cwd: "/" };
	assert.equal(compactionNotice(fallback), undefined);
	const differs = compactionNotice({ ...fallback, reason: 'request field "tools" differs', mismatch: { captured: "a", rebuilt: "b" } });
	assert.equal(differs?.message, "Couldn't compact from the warm cache: request field \"tools\" differs. Using Pi's compaction instead.");
	assert.match(compactionNotice({ ...fallback, trigger: "expiry", outcome: "cancelled" })?.message ?? "", /when you return\.$/);
});
