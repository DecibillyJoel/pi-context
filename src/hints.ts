import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContextUsage } from "@earendil-works/pi-coding-agent";
import { formatTokens } from "./utils.js";

export interface HintConfig {
    enabled: boolean;
    intervalPercent: number;
    minPercent: number;
}

export const DEFAULT_HINT_CONFIG: HintConfig = { enabled: true, intervalPercent: 8, minPercent: 18 };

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

/** Read `piContext.hints` from the agent settings file. Write no file. */
export function loadHintConfig(path?: string): HintConfig {
    const settingsPath = path ??
        join(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "settings.json");
    try {
        const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { piContext?: { hints?: unknown } } | null;
        return normalizeHintConfig(settings?.piContext?.hints);
    } catch {
        return { ...DEFAULT_HINT_CONFIG };
    }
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

export function planHint(
    usage: ContextUsage | undefined,
    nextThreshold: number,
    config: HintConfig,
): { send: boolean; nextThreshold: number; text?: string } {
    if (usage?.percent == null || !Number.isFinite(usage.percent)) return { send: false, nextThreshold };
    const state = nextHintState(usage.percent, nextThreshold, config);
    if (!state.send) return state;
    const tokens = usage.tokens != null && Number.isFinite(usage.tokens)
        ? ` (${formatTokens(usage.tokens)} of ${formatTokens(usage.contextWindow)} tokens)` : "";
    return {
        ...state,
        text: `Context hint: ${usage.percent.toFixed(1)}% of the window is used${tokens}. Use context_checkpoint, context_timeline, or context_compact when a finished stretch of work is a good compact target.`,
    };
}
