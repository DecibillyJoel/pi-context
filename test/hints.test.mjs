import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    DEFAULT_HINT_CONFIG, initialHintThreshold, loadHintConfig, nextHintState, normalizeHintConfig, planHint,
} from "../dist/hints.js";
import { estimateHistoryTokens, HintMessageType } from "../dist/utils.js";

test("normalizeHintConfig falls back to defaults for missing and invalid values", () => {
    assert.deepEqual(normalizeHintConfig(undefined), { enabled: true, intervalPercent: 8, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: false, intervalPercent: 0, minPercent: 140 }),
        { enabled: false, intervalPercent: 8, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: "yes", intervalPercent: 101, minPercent: -1 }),
        { enabled: true, intervalPercent: 8, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: true, intervalPercent: 10, minPercent: 0 }),
        { enabled: true, intervalPercent: 10, minPercent: 0 });
});

test("nextHintState follows the threshold grid", () => {
    const config = DEFAULT_HINT_CONFIG;
    assert.equal(initialHintThreshold(config), 18);
    assert.deepEqual(nextHintState(17.9, 18, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(18.0, 18, config), { send: true, nextThreshold: 26 });
    assert.deepEqual(nextHintState(25.9, 26, config), { send: false, nextThreshold: 26 });
    assert.deepEqual(nextHintState(26.0, 26, config), { send: true, nextThreshold: 34 });
});

test("nextHintState sends once when percent crosses several thresholds", () => {
    const config = DEFAULT_HINT_CONFIG;
    assert.deepEqual(nextHintState(10, 18, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(50, 18, config), { send: true, nextThreshold: 58 });
});

test("nextHintState finishes quickly for a tiny interval", () => {
    const config = { enabled: true, intervalPercent: 1e-10, minPercent: 18 };
    const state = nextHintState(50, 18, config);
    assert.equal(state.send, true);
    assert.ok(Number.isFinite(state.nextThreshold));
    assert.ok(state.nextThreshold > 50);
    assert.equal(nextHintState(50, 18, { ...config, intervalPercent: 0 }).nextThreshold, Number.POSITIVE_INFINITY);
});

test("nextHintState rearms below minPercent and never sends when disabled", () => {
    const config = DEFAULT_HINT_CONFIG;
    assert.deepEqual(nextHintState(10, 34, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(17.9, 34, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(99, 18, { ...config, enabled: false }), { send: false, nextThreshold: 18 });
});

test("planHint formats the usage percent and names the three tools", () => {
    const plan = planHint({ tokens: 270336, contextWindow: 1024000, percent: 26.4 }, 26, DEFAULT_HINT_CONFIG);
    assert.equal(plan.send, true);
    assert.equal(plan.nextThreshold, 34);
    assert.match(plan.text, /26\.4%/);
    assert.match(plan.text, /context_checkpoint/);
    assert.match(plan.text, /context_timeline/);
    assert.match(plan.text, /context_compact/);
    assert.deepEqual(planHint(undefined, 18, DEFAULT_HINT_CONFIG), { send: false, nextThreshold: 18 });
    assert.deepEqual(planHint({ tokens: null, contextWindow: 128000, percent: null }, 18, DEFAULT_HINT_CONFIG),
        { send: false, nextThreshold: 18 });
});

test("loadHintConfig reads settings.json from the agent directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-hints-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        assert.deepEqual(loadHintConfig(join(dir, "missing.json")), { enabled: true, intervalPercent: 8, minPercent: 18 });
        writeFileSync(join(dir, "settings.json"), JSON.stringify({
            piContext: { hints: { enabled: false, intervalPercent: 12, minPercent: 20 } },
        }));
        assert.deepEqual(loadHintConfig(join(dir, "settings.json")),
            { enabled: false, intervalPercent: 12, minPercent: 20 });
        process.env.PI_CODING_AGENT_DIR = dir;
        assert.deepEqual(loadHintConfig(), { enabled: false, intervalPercent: 12, minPercent: 20 });
        writeFileSync(join(dir, "settings.json"), "{ not json");
        assert.deepEqual(loadHintConfig(), { enabled: true, intervalPercent: 8, minPercent: 18 });
    } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a hint custom message costs zero history tokens", () => {
    const entry = { type: "custom_message", customType: HintMessageType, content: "Context hint: 18.0% " + "x".repeat(400), display: false };
    assert.equal(estimateHistoryTokens(entry), 0);
});
