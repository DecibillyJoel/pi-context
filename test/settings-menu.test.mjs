import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import registerContext from "../dist/index.js";
import { DEFAULT_HINT_CONFIG, loadHintConfig, saveHintConfig } from "../dist/hints.js";
import { registerContextSettingsCommand, summaryText } from "../dist/menu.js";

function registerCommands(pi = {}) {
    const commands = new Map();
    const full = {
        registerTool: () => {},
        registerMessageRenderer: () => {},
        on: () => {},
        sendUserMessage: () => {},
        appendEntry: () => {},
        ...pi,
        registerCommand: (name, definition) => commands.set(name, definition),
    };
    registerContext(full);
    return commands;
}

function fakeContext({ responses = [], inputs = [], hasUI = true } = {}) {
    const notified = [];
    const selections = [];
    return {
        notified,
        selections,
        hasUI,
        sessionManager: {
            getBranch: () => [],
            getTree: () => [],
            getLeafId: () => undefined,
            getLabel: () => undefined,
        },
        ui: {
            notify: (message, level) => notified.push({ message, level }),
            select: async (title, rows) => {
                selections.push({ title, rows });
                return responses.shift();
            },
            input: async () => inputs.shift(),
        },
    };
}

test("saveHintConfig preserves other settings and piContext keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-save-"));
    try {
        const path = join(dir, "settings.json");
        writeFileSync(path, JSON.stringify({ theme: "dark", piContext: { skill: true }, other: 1 }));
        await saveHintConfig({ enabled: false, intervalPercent: 20, minPercent: 5 }, path);
        const saved = JSON.parse(readFileSync(path, "utf8"));
        assert.deepEqual(saved, {
            theme: "dark",
            piContext: { skill: true, hints: { enabled: false, intervalPercent: 20, minPercent: 5 } },
            other: 1,
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("saveHintConfig creates settings.json when it is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-save-"));
    try {
        const path = join(dir, "nested", "settings.json");
        await saveHintConfig({ enabled: true, intervalPercent: 12, minPercent: 18 }, path);
        assert.deepEqual(loadHintConfig(path), { enabled: true, intervalPercent: 12, minPercent: 18 });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pi-context registers the menu and keeps the acm compatibility command", () => {
    const commands = registerCommands();
    assert.ok(commands.has("pi-context"));
    assert.ok(commands.has("acm"));
    assert.equal(commands.has("context"), false);
});

test("pi-context menu saves hint switches and applies them immediately", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-menu-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        process.env.PI_CODING_AGENT_DIR = dir;
        writeFileSync(join(dir, "settings.json"), JSON.stringify({ keep: true }));
        const commands = registerCommands();
        const ctx = fakeContext({ responses: ["Hints: on", "off", "Done"] });
        await commands.get("pi-context").handler("", ctx);
        const saved = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
        assert.equal(saved.keep, true);
        assert.deepEqual(saved.piContext.hints, { enabled: false, intervalPercent: 12, minPercent: 18 });
        assert.match(ctx.selections[0].rows.join("\n"), /Dashboard/);
        assert.match(ctx.selections[0].rows.join("\n"), /Hint interval: 12%/);
        assert.match(ctx.selections[0].rows.join("\n"), /Hint minimum: 18%/);
    } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pi-context menu validates percent ranges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-menu-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        process.env.PI_CODING_AGENT_DIR = dir;
        writeFileSync(join(dir, "settings.json"), JSON.stringify({}));
        const commands = registerCommands();
        const ctx = fakeContext({
            responses: ["Hint interval: 12%", "Hint minimum: 18%", "Done"],
            inputs: ["0", "101"],
        });
        await commands.get("pi-context").handler("", ctx);
        assert.equal(loadHintConfig(join(dir, "settings.json")).intervalPercent, 12);
        assert.equal(loadHintConfig(join(dir, "settings.json")).minPercent, 18);
        assert.equal(ctx.notified.filter((item) => item.level === "warning").length, 2);
    } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pi-context menu reset writes defaults and preserves other keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-menu-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        process.env.PI_CODING_AGENT_DIR = dir;
        writeFileSync(join(dir, "settings.json"), JSON.stringify({
            keep: true,
            piContext: { hints: { enabled: false, intervalPercent: 5, minPercent: 3 }, other: "x" },
        }));
        const commands = registerCommands();
        const ctx = fakeContext({ responses: ["Reset to defaults", "Done"] });
        await commands.get("pi-context").handler("", ctx);
        const saved = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
        assert.equal(saved.keep, true);
        assert.equal(saved.piContext.other, "x");
        assert.deepEqual(saved.piContext.hints, DEFAULT_HINT_CONFIG);
    } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pi-context menu applies the saved config to the running session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-menu-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
        process.env.PI_CODING_AGENT_DIR = dir;
        const commands = new Map();
        let current = { ...DEFAULT_HINT_CONFIG };
        registerContextSettingsCommand(
            { registerCommand: (name, definition) => commands.set(name, definition) },
            () => current,
            (config) => { current = config; },
        );
        const ctx = fakeContext({ responses: ["Hint interval: 12%", "Done"], inputs: ["5"] });
        await commands.get("pi-context").handler("", ctx);
        assert.equal(current.intervalPercent, 5);
        assert.equal(loadHintConfig(join(dir, "settings.json")).intervalPercent, 5);
    } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("pi-context no-UI mode prints current values", async () => {
    const commands = registerCommands();
    const ctx = fakeContext({ hasUI: false });
    await commands.get("pi-context").handler("", ctx);
    assert.ok(ctx.notified.length > 0);
    assert.equal(ctx.notified[0].message, summaryText(DEFAULT_HINT_CONFIG));
});
