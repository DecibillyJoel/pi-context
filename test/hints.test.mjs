import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    DEFAULT_HINT_CONFIG, filterHintMessages, hintReductionGoal, hintTier, hintText, initialHintThreshold,
    loadHintConfig, nextHintState, normalizeHintConfig, planHint,
} from "../dist/hints.js";
import { estimateHistoryTokens, HintMessageType } from "../dist/utils.js";

test("normalizeHintConfig falls back to defaults for missing and invalid values", () => {
    assert.deepEqual(normalizeHintConfig(undefined), { enabled: true, intervalPercent: 12, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: false, intervalPercent: 0, minPercent: 140 }),
        { enabled: false, intervalPercent: 12, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: "yes", intervalPercent: 101, minPercent: -1 }),
        { enabled: true, intervalPercent: 12, minPercent: 18 });
    assert.deepEqual(normalizeHintConfig({ enabled: true, intervalPercent: 10, minPercent: 0 }),
        { enabled: true, intervalPercent: 10, minPercent: 0 });
});

test("nextHintState follows the threshold grid", () => {
    const config = DEFAULT_HINT_CONFIG;
    assert.equal(initialHintThreshold(config), 18);
    assert.deepEqual(nextHintState(17.9, 18, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(18.0, 18, config), { send: true, nextThreshold: 30 });
    assert.deepEqual(nextHintState(29.9, 30, config), { send: false, nextThreshold: 30 });
    assert.deepEqual(nextHintState(30.0, 30, config), { send: true, nextThreshold: 42 });
});

test("nextHintState sends once when percent crosses several thresholds", () => {
    const config = DEFAULT_HINT_CONFIG;
    assert.deepEqual(nextHintState(10, 18, config), { send: false, nextThreshold: 18 });
    assert.deepEqual(nextHintState(50, 18, config), { send: true, nextThreshold: 54 });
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

test("planHint formats the usage percent and the reduction goal", () => {
    const plan = planHint({ tokens: 307200, contextWindow: 1024000, percent: 30 }, 30, DEFAULT_HINT_CONFIG);
    assert.equal(plan.send, true);
    assert.equal(plan.nextThreshold, 42);
    assert.match(plan.text, /^<context-reminder>/);
    assert.match(plan.text, /30\.0%/);
    assert.match(plan.text, /Reduction goal: 45% \(aim for 16\.5% or less\)/);
    assert.match(plan.text, /context_timeline/);
    assert.match(plan.text, /context_compact/);
    assert.deepEqual(planHint(undefined, 18, DEFAULT_HINT_CONFIG), { send: false, nextThreshold: 18 });
    assert.deepEqual(planHint({ tokens: null, contextWindow: 128000, percent: null }, 18, DEFAULT_HINT_CONFIG),
        { send: false, nextThreshold: 18 });
});

test("hintReductionGoal uses 30% plus half the usage percent", () => {
    assert.deepEqual(hintReductionGoal(20), { reduction: 40, goal: 12 });
    assert.deepEqual(hintReductionGoal(40), { reduction: 50, goal: 20 });
    assert.ok(Math.abs(hintReductionGoal(66.1).reduction - 63.05) < 1e-9);
    assert.ok(Math.abs(hintReductionGoal(66.1).goal - 24.42395) < 1e-9);
    assert.equal(hintReductionGoal(100).reduction, 80);
    assert.ok(Math.abs(hintReductionGoal(100).goal - 20) < 1e-9);
});

test("hintTier follows the usage thresholds", () => {
    assert.equal(hintTier(19.9), "soft");
    assert.equal(hintTier(20), "guided");
    assert.equal(hintTier(40), "guided");
    assert.equal(hintTier(40.1), "strong");
});

test("hintText uses soft, guided, and strong wording", () => {
    const soft = hintText({ tokens: 180000, contextWindow: 1024000, percent: 18 });
    assert.match(soft, /Consider compacting a finished stretch/);
    assert.match(soft, /judgement on if, when, and how much to compact/);
    assert.match(soft, /A context change replaces the agent\. The summary must include a complete statefulness update and handoff\./);
    const guided = hintText({ tokens: 300000, contextWindow: 1024000, percent: 30 });
    assert.match(guided, /Compact now or soon\./);
    assert.match(guided, /You may keep what is important/);
    assert.match(guided, /A context change replaces the agent\. The summary must include a complete statefulness update and handoff\./);
    const strong = hintText({ tokens: 600000, contextWindow: 1024000, percent: 60 });
    assert.match(strong, /Compact now, before the next task step/);
    assert.match(strong, /Keep only what is absolutely strictly necessary/);
    assert.match(strong, /A context change replaces the agent\. The summary must include a complete statefulness update and handoff\./);
    assert.equal(hintText(undefined), undefined);
});

test("filterHintMessages keeps only the newest hint", () => {
    const hint = (text) => ({ role: "custom", customType: HintMessageType, content: text });
    const user = (text) => ({ role: "user", content: text });
    const messages = [hint("old"), user("work"), hint("new"), user("more")];
    assert.deepEqual(filterHintMessages(messages), [user("work"), hint("new"), user("more")]);
    const one = [user("work"), hint("only")];
    assert.equal(filterHintMessages(one), one);
    const none = [user("work")];
    assert.equal(filterHintMessages(none), none);
});

test("loadHintConfig reads settings.json from the agent directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-hints-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        assert.deepEqual(loadHintConfig(join(dir, "missing.json")), { enabled: true, intervalPercent: 12, minPercent: 18 });
        writeFileSync(join(dir, "settings.json"), JSON.stringify({
            piContext: { hints: { enabled: false, intervalPercent: 12, minPercent: 20 } },
        }));
        assert.deepEqual(loadHintConfig(join(dir, "settings.json")),
            { enabled: false, intervalPercent: 12, minPercent: 20 });
        process.env.PI_CODING_AGENT_DIR = dir;
        assert.deepEqual(loadHintConfig(), { enabled: false, intervalPercent: 12, minPercent: 20 });
        writeFileSync(join(dir, "settings.json"), "{ not json");
        assert.deepEqual(loadHintConfig(), { enabled: true, intervalPercent: 12, minPercent: 18 });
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
