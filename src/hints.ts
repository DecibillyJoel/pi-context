import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ContextUsage } from "@earendil-works/pi-coding-agent";
import { formatTokens, HintMessageType } from "./utils.js";

export interface HintConfig {
    enabled: boolean;
    intervalPercent: number;
    minPercent: number;
}

export const DEFAULT_HINT_CONFIG: HintConfig = { enabled: true, intervalPercent: 12, minPercent: 18 };

/** Read one percentage field. The interval must be above zero; both are at most 100. */
const percentValue = (value: unknown, min: number, minExclusive: boolean, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && (minExclusive ? value > min : value >= min) && value <= 100
        ? value : fallback;

/** Invalid or missing values fall back to the default one field at a time. */
export function normalizeHintConfig(raw: unknown): HintConfig {
    const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    return {
        enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_HINT_CONFIG.enabled,
        intervalPercent: percentValue(source.intervalPercent, 0, true, DEFAULT_HINT_CONFIG.intervalPercent),
        minPercent: percentValue(source.minPercent, 0, false, DEFAULT_HINT_CONFIG.minPercent),
    };
}

/** The pi agent settings file. PI_CODING_AGENT_DIR wins, as it does in pi itself. */
export function settingsPath(): string {
    return join(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "settings.json");
}

/** Read `piContext.hints` from the agent settings file. Write no file. */
export function loadHintConfig(path: string = settingsPath()): HintConfig {
    try {
        const settings = JSON.parse(readFileSync(path, "utf8")) as { piContext?: { hints?: unknown } } | null;
        return normalizeHintConfig(settings?.piContext?.hints);
    } catch {
        return { ...DEFAULT_HINT_CONFIG };
    }
}

/** Read the whole settings object, or an empty object when the file is missing. */
async function readSettings(path: string): Promise<Record<string, unknown>> {
    let raw: string;
    try {
        raw = await readFile(path, "utf8");
    } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return {};
        throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("settings.json must contain a JSON object.");
    }
    return parsed as Record<string, unknown>;
}

/** Write `piContext.hints` to settings.json and keep every other key. */
export async function saveHintConfig(config: HintConfig, path: string = settingsPath()): Promise<void> {
    const settings = await readSettings(path);
    const existing = settings.piContext;
    const piContext = existing && typeof existing === "object" && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) } : {};
    piContext.hints = normalizeHintConfig(config);
    settings.piContext = piContext;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

export function initialHintThreshold(config: HintConfig): number {
    return config.minPercent;
}

/** Send one nudge per crossing and advance to the first grid point above the current percent. */
export function nextHintState(percent: number, nextThreshold: number, config: HintConfig): { send: boolean; nextThreshold: number } {
    if (!config.enabled || !Number.isFinite(percent)) return { send: false, nextThreshold };
    if (percent < config.minPercent) return { send: false, nextThreshold: config.minPercent };
    if (percent < nextThreshold) return { send: false, nextThreshold };
    let next = nextThreshold;
    if (config.intervalPercent > 0) {
        const steps = Math.floor((percent - next) / config.intervalPercent + 1e-9) + 1;
        next = Math.round((next + steps * config.intervalPercent) * 1e9) / 1e9;
        // A tiny interval can round back to the current percent on the 1e-9 grid.
        if (!(next > percent)) next = Math.round((percent + Math.max(config.intervalPercent, 1e-9)) * 1e9) / 1e9;
        if (!(next > percent)) next = percent + config.intervalPercent;
    } else {
        next = Number.POSITIVE_INFINITY;
    }
    return { send: true, nextThreshold: next };
}

/**
 * Reduction goal for one usage percent: 30% + usage/2. The goal is the share of
 * the current context to remove, so the target usage is percent * (1 - goal/100).
 */
export function hintReductionGoal(percent: number): { reduction: number; goal: number } {
    const reduction = Math.min(100, 30 + percent / 2);
    return { reduction, goal: Math.max(0, percent * (1 - reduction / 100)) };
}

/** Hint hardness follows usage: soft below 20%, guided to 40%, strong above 40%. */
export function hintTier(percent: number): "soft" | "guided" | "strong" {
    if (percent < 20) return "soft";
    if (percent <= 40) return "guided";
    return "strong";
}

export const formatPercent = (n: number) => `${Math.round(n * 10) / 10}%`;

/** Build the harness reminder text for one usage value. Return undefined for unknown usage. */
export function hintText(usage: ContextUsage | undefined): string | undefined {
    if (usage?.percent == null || !Number.isFinite(usage.percent)) return undefined;
    const percent = usage.percent;
    const tokens = usage.tokens != null && Number.isFinite(usage.tokens)
        ? ` (${formatTokens(usage.tokens)} of ${formatTokens(usage.contextWindow)} tokens)` : "";
    const { reduction, goal } = hintReductionGoal(percent);
    const head = `Context hint: ${percent.toFixed(1)}% of the window is used${tokens}. ` +
        `Reduction goal: ${formatPercent(reduction)} (aim for ${formatPercent(goal)} or less). ` +
        "A context change replaces the agent. The summary must include a complete statefulness update and handoff.";
    const tier = hintTier(percent);
    const action = tier === "soft"
        ? "Consider compacting a finished stretch. If you are going to compact, run context_timeline, then call context_compact if a target is useful. " +
            "A recent anchor removes little. You may use your judgement on if, when, and how much to compact."
        : tier === "guided"
            ? "Compact now or soon. Run context_timeline, then call context_compact to the oldest anchor whose state you can summarize. " +
                "A recent anchor removes little. You may keep what is important."
            : "Compact now, before the next task step. Run context_timeline, then call context_compact to the oldest anchor whose state you can summarize. " +
                "A recent anchor removes little. Keep only what is absolutely strictly necessary.";
    return `<context-reminder>\n${head}\n${action}\n</context-reminder>`;
}

export function planHint(
    usage: ContextUsage | undefined,
    nextThreshold: number,
    config: HintConfig,
): { send: boolean; nextThreshold: number; text?: string } {
    if (usage?.percent == null || !Number.isFinite(usage.percent)) return { send: false, nextThreshold };
    const state = nextHintState(usage.percent, nextThreshold, config);
    if (!state.send) return state;
    return { ...state, text: hintText(usage) };
}

/** Keep only the newest hint in model history. Older hints describe stale usage. */
export function filterHintMessages<T extends { role?: unknown; customType?: unknown }>(messages: T[]): T[] {
    const isHint = (message: T) => message.role === "custom" && message.customType === HintMessageType;
    let newest = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (isHint(messages[i])) {
            newest = i;
            break;
        }
    }
    if (newest < 0) return messages;
    const filtered = messages.filter((message, index) => index === newest || !isHint(message));
    return filtered.length === messages.length ? messages : filtered;
}
