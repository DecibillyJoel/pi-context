import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { openContextDashboard } from "./context.js";
import {
    DEFAULT_HINT_CONFIG,
    saveHintConfig,
    type HintConfig,
} from "./hints.js";

const onOff = (value: boolean): string => (value ? "on" : "off");

/** One-line summary for sessions without a UI. */
export function summaryText(config: HintConfig): string {
    return [
        "Pi context",
        `Hints: ${onOff(config.enabled)}`,
        `Hint interval: ${config.intervalPercent}%`,
        `Hint minimum: ${config.minPercent}%`,
    ].join("\n");
}

async function editPercent(
    ctx: ExtensionCommandContext,
    title: string,
    current: number,
    min: number,
    max: number,
    message: string,
): Promise<number | undefined> {
    const typed = await ctx.ui.input(title, String(current));
    if (typed === undefined) return undefined;
    const trimmed = typed.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
        ctx.ui.notify(message, "warning");
        return undefined;
    }
    return parsed;
}

async function commit(
    ctx: ExtensionCommandContext,
    config: HintConfig,
    apply: (config: HintConfig) => void,
): Promise<boolean> {
    try {
        await saveHintConfig(config);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Could not save settings: ${message} The change was not applied.`, "warning");
        return false;
    }
    apply(config);
    return true;
}

async function runMenu(
    pi: ExtensionAPI,
    ctx: ExtensionCommandContext,
    initial: HintConfig,
    apply: (config: HintConfig) => void,
): Promise<void> {
    let current = initial;
    while (true) {
        const rows = [
            "Dashboard",
            `Hints: ${onOff(current.enabled)}`,
            `Hint interval: ${current.intervalPercent}%`,
            `Hint minimum: ${current.minPercent}%`,
            "Reset to defaults",
            "Done",
        ];
        const choice = await ctx.ui.select("Pi context", rows);
        if (choice === undefined || choice === "Done") return;

        if (choice === "Dashboard") {
            await openContextDashboard(pi, ctx);
        } else if (choice === "Reset to defaults") {
            const next = { ...DEFAULT_HINT_CONFIG };
            if (await commit(ctx, next, apply)) current = next;
        } else if (choice.startsWith("Hints:")) {
            const picked = await ctx.ui.select("Context hints", ["on", "off"]);
            if (picked === undefined) continue;
            const next = { ...current, enabled: picked === "on" };
            if (await commit(ctx, next, apply)) current = next;
        } else if (choice.startsWith("Hint interval:")) {
            const value = await editPercent(
                ctx,
                "Hint interval in percent (1-100)",
                current.intervalPercent,
                1,
                100,
                "Hint interval must be a number from 1 to 100.",
            );
            if (value === undefined) continue;
            const next = { ...current, intervalPercent: value };
            if (await commit(ctx, next, apply)) current = next;
        } else if (choice.startsWith("Hint minimum:")) {
            const value = await editPercent(
                ctx,
                "Hint minimum in percent (0-100)",
                current.minPercent,
                0,
                100,
                "Hint minimum must be a number from 0 to 100.",
            );
            if (value === undefined) continue;
            const next = { ...current, minPercent: value };
            if (await commit(ctx, next, apply)) current = next;
        }
    }
}

/** Register the /pi-context settings menu and dashboard opener. */
export function registerContextSettingsCommand(
    pi: ExtensionAPI,
    getHintConfig: () => HintConfig,
    applyHintConfig: (config: HintConfig) => void,
): void {
    pi.registerCommand("pi-context", {
        description: "Configure context hints and open the context dashboard",
        handler: async (_args, ctx) => {
            if (!ctx.hasUI) {
                ctx.ui.notify(summaryText(getHintConfig()));
                return;
            }
            await runMenu(pi, ctx, getHintConfig(), applyHintConfig);
        },
    });
}
