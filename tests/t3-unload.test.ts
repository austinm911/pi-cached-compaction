import assert from "node:assert/strict";
import test from "node:test";
import { runsUnderT3, T3_IDLE_UNLOAD_MS, T3_UNLOAD_LEAD_MS, unloadCompactAt } from "../t3-unload.ts";

const minute = 60_000;

test("t3 unload: a 1-hour cache compacts before T3 stops the idle process; a cache that dies first keeps the expiry timer", () => {
	const idle = 1_000_000;
	assert.equal(unloadCompactAt(idle + 60 * minute, idle), idle + T3_IDLE_UNLOAD_MS - T3_UNLOAD_LEAD_MS);
	// GPT's 30-minute cache, counted from the request, ends before T3's clock, counted from the run's end.
	assert.equal(unloadCompactAt(idle + 29 * minute, idle), undefined);
	assert.equal(unloadCompactAt(idle + T3_IDLE_UNLOAD_MS, idle), undefined);
});

test("t3 unload: T3 is recognized by its MCP endpoint", () => {
	assert.equal(runsUnderT3({ T3_MCP_URL: "http://127.0.0.1:1/mcp" }), true);
	assert.equal(runsUnderT3({}), false);
});
