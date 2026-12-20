import {
    keyText,
    type ContextUsage,
    type ExtensionAPI,
    type ExtensionContext,
    type ProjectedSessionEntry,
    type SessionBoundaryDraft,
    type SessionEntry,
    type SessionTreeNode,
    type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
    Type,
    type Static,
    type TextContent,
    type ImageContent,
    type ToolCall,
    type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";
import { CompactionSummaryType, estimateHistoryTokens, formatTokens, formatContextUsage, HintMessageType, isContextTool as isInternal, isFoldableEntry, parseCheckpointPhase, SkillMessageType } from "./utils.js";
import { filterCompactionMessages, filterNativeCompaction, getCompactionContextUsage, getCompactionProjection, isFoldedEntry, type CompactionDetails } from "./compaction-context.js";
import { DEFAULT_HINT_CONFIG, filterHintMessages, formatPercent, hintReductionGoal, hintText, initialHintThreshold, loadHintConfig, planHint, type HintConfig } from "./hints.js";
import { registerContextTimeline } from "./timeline.js";
import { registerContextSettingsCommand } from "./menu.js";
import { SkillText } from "./skill.js";

export type { CompactionDetails } from "./compaction-context.js";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

const PiContextCustomMessageType = "pi-context";

// Locate the assistant message whose tool call requested compaction. Nested calls
// (codemode scripts or other tools using ctx.executeTool) get Pi-assigned IDs of
// the form <parent id>/<n>; parent IDs are opaque and may contain slashes.
const findCompactRequest = (branch: readonly SessionEntry[], toolCallId: string): string | undefined => {
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        for (const block of entry.message.content) {
            if (block.type !== "toolCall") continue;
            if (block.id === toolCallId && block.name === "context_compact") return entry.id;
            if (toolCallId.startsWith(`${block.id}/`) &&
                /^\d+(\/\d+)*$/.test(toolCallId.slice(block.id.length + 1))) return entry.id;
        }
    }
};

const isRootTarget = (target: string) => target.toLowerCase() === "root";

/**
 * Find the entry carrying a checkpoint name. Pi keeps one label per entry but not one
 * entry per label (users can also label in /tree), so prefer the newest match on the
 * active path, then any other branch. Iterative DFS avoids stack overflows on deep histories.
 */
const findCheckpoint = (sm: ReadonlySessionManager, name: string): string | undefined => {
    const branch = sm.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
        if (sm.getLabel(branch[i].id) === name) return branch[i].id;
    }
    const stack: SessionTreeNode[] = [...sm.getTree()];
    while (stack.length > 0) {
        const n = stack.pop()!;
        if (sm.getLabel(n.entry.id) === name) return n.entry.id;
        stack.push(...n.children);
    }
};

/** Checkpoint names win over entry IDs; unresolved targets are validated by the caller. */
const resolveTargetId = (sm: ReadonlySessionManager, target: string): string => {
    if (isRootTarget(target)) {
        const tree = sm.getTree();
        return tree.length > 0 ? tree[0].entry.id : target;
    }
    return findCheckpoint(sm, target) ?? target;
};

/** Reject names that a later target could not resolve to exactly this checkpoint. */
const checkpointNameError = (sm: ReadonlySessionManager, name: string, pendingName?: string): string | undefined => {
    if (!name.trim()) return "Checkpoint name must not be empty.";
    if (isRootTarget(name)) return `Checkpoint name '${name}' is reserved: root means the start of the current context. Use a different name.`;
    if (sm.getEntry(name)) return `Checkpoint name '${name}' is already an entry ID. Use a different name.`;
    const existing = findCheckpoint(sm, name);
    if (existing) return `Checkpoint '${name}' already exists at ${existing}. Checkpoint names must be unique. Use a different name or remove the existing one first.`;
    if (name === pendingName) return `Checkpoint '${name}' is already reserved as the backup checkpoint of a pending compaction. Use a different name.`;
};

/**
 * Locate a compaction target in the current model context. Pi's native compaction
 * has already summarized history before its kept range, so a target there cannot
 * preserve its original prefix. Root means the start of the current context.
 * Returns the context-ordered projection and index.
 */
const locateContextTarget = (sm: ReadonlySessionManager, targetId: string, root: boolean) => {
    const projection = getCompactionProjection(sm);
    if (root) return { projection, index: -1 };
    const index = projection.findIndex((entry) => entry.sourceEntry.id === targetId);
    if (index < 0) return { projection, index, reason: "outside" as const };
    if (isFoldedEntry(projection[index])) return { projection, index, reason: "folded" as const };
    return { projection, index };
};

const ContextCompactDescription = "Compact the conversation after an earlier checkpoint or history node into a summarized continuation. Compaction creates a successor agent that takes over the session. The successor sees only the resulting model context and has no raw memory of the removed work. The summary is a required statefulness update and handoff for that successor. The selected target is where the continuation starts. Every entry after the target leaves the model context, so an anchor near the head removes little. Use root, or the oldest checkpoint whose state the summary can carry, when the context must drop a lot. This changes conversation history only. It does not modify or roll back disk files or external systems.";
const ContextCompactParams = Type.Object({
    target: Type.String({ description: "Checkpoint name, history node ID, or root to use as the starting point for the summarized continuation. Every entry after this point leaves the model context. An anchor near the head removes little. Use root or the oldest usable checkpoint when the context must drop a lot." }),
    summary: Type.String({ description: "Statefulness update and handoff injected into the summarized continuation for the successor agent. Restore current task and user intent, decisions and constraints, external state and changed files (processes, browser, tickets, remote state), validation status and risks, source anchors and evidence, open questions, and the exact next step. Do not rely on backupCheckpoint for details needed in the next phase." }),
    backupCheckpoint: Type.Optional(Type.String({ description: "Optional checkpoint name to label the current conversation state before compacting. This is only a recovery pointer; the summary must still contain the state needed to continue." })),
});

const ContextCheckpointDescription = "Create a named anchor by labeling a conversation history node. A checkpoint is a read-only marker. It does not change the model context, replace the agent, branch, summarize, or affect external state. It marks an anchor for a future handoff in timeline or compact target selection.";
const ContextCheckpointParams = Type.Object({
    name: Type.String({ description: "Unique <scope>-<phase> name; phase suffixes: start, done (stable result), pivot (change approach), pause, resume. Keep scope consistent within a phase's lifecycle; other names remain ordinary anchors." }),
    target: Type.Optional(Type.String({ description: "Optional history node ID or checkpoint name to label. Defaults to the current meaningful position near the conversation head." })),
});

interface PendingCompactRequest extends Static<typeof ContextCompactParams> {
    targetId: string;
    /** Root folds the whole current context. */
    root: boolean;
    requestEntryId: string;
    invalidated?: boolean;
}

// Context tool results describe pre-fold state; a script whose recorded calls were
// all context tools is management traffic too. Anything else is kept as task output.
const isManagementResult = (result: ToolResultMessage) => {
    if (isInternal(result.toolName)) return true;
    const record = result.nestedCalls;
    return record?.complete === true && record.calls.length > 0 &&
        record.calls.every((call) => isInternal(call.name));
};

const truncate = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;

interface FoldSelection {
    folded: SessionEntry[];
    keptCalls: Set<string>;
    keepToolResultsOf?: string;
}

/** Collect the entries after a target that a compaction removes, in context order. */
const collectFold = (projection: ProjectedSessionEntry[], targetIndex: number): FoldSelection => {
    // Keep results answering calls of the last assistant message at or before the target.
    const keptCalls = new Set<string>();
    let keepToolResultsOf: string | undefined;
    for (let i = targetIndex; i >= 0; i--) {
        const entry = projection[i].sourceEntry;
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        keepToolResultsOf = entry.id;
        for (const block of entry.message.content) if (block.type === "toolCall") keptCalls.add(block.id);
        break;
    }
    // Context order, not raw order: a native compaction summary leads the context.
    // Non-foldable entries (system loadout, user bash, branch summaries, native
    // compaction) stay visible to preserve required state and existing behavior.
    const folded = projection.slice(targetIndex + 1).flatMap(({ sourceEntry, messages }) => {
        if (!messages.length || !isFoldableEntry(sourceEntry)) return [];
        if (sourceEntry.type === "message" && sourceEntry.message.role === "toolResult" &&
            keptCalls.has(sourceEntry.message.toolCallId)) return [];
        return [sourceEntry];
    });
    return { folded, keptCalls, keepToolResultsOf };
};

/** Estimated usage after a fold. The summary adds a small amount that this ignores. */
const usageAfterFold = (usage: ContextUsage | undefined, foldedTokens: number) => {
    if (usage?.tokens == null || !Number.isFinite(usage.tokens) || !usage.contextWindow) return undefined;
    const tokens = Math.max(0, usage.tokens - foldedTokens);
    return { tokens, percent: tokens / usage.contextWindow * 100 };
};

const removedShare = (usage: ContextUsage | undefined, foldedTokens: number): number | undefined =>
    usage?.tokens != null && usage.tokens > 0 && foldedTokens >= 0 ? foldedTokens / usage.tokens * 100 : undefined;

/** Model-visible result of a compact request, before the fold at turn_end. */
const compactStartText = (
    target: string, folded: number, foldedTokens: number, usage: ContextUsage | undefined, minPercent: number,
): string => {
    let text = `compact start: target '${target}' replaces ${folded} entries (~${formatTokens(foldedTokens)} tokens).`;
    if (usage?.percent == null || !Number.isFinite(usage.percent)) return text;
    const tokens = usage.tokens != null ? ` (${formatTokens(usage.tokens)} of ${formatTokens(usage.contextWindow)} tokens)` : "";
    text += ` Context usage now: ${usage.percent.toFixed(1)}%${tokens}.`;
    const after = usageAfterFold(usage, foldedTokens);
    if (after) text += ` Estimated context after compaction: ${after.percent.toFixed(1)}% (~${formatTokens(after.tokens)} tokens).`;
    const removed = removedShare(usage, foldedTokens);
    if (removed != null && usage.percent >= minPercent) {
        const { reduction } = hintReductionGoal(usage.percent);
        text += removed >= reduction
            ? ` This target meets the reduction goal of ${formatPercent(reduction)}.`
            : ` This target removes about ${formatPercent(removed)}, below the goal of ${formatPercent(reduction)}.` +
                " After this step, call context_compact again to an older anchor or root to remove more.";
    }
    return text;
};

/** Model-visible outcome of a committed compaction, before the handoff summary. */
const compactOutcomeText = (
    usage: ContextUsage | undefined, folded: number, foldedTokens: number, minPercent: number,
): string => {
    let text = `The summary replaced ${folded} entries (~${formatTokens(foldedTokens)} tokens).`;
    if (usage?.percent == null || !Number.isFinite(usage.percent)) return text;
    text += ` Context usage before: ${formatContextUsage(usage, true)}.`;
    const after = usageAfterFold(usage, foldedTokens);
    if (after) text += ` Estimated context after: ~${after.percent.toFixed(1)}%.`;
    const removed = removedShare(usage, foldedTokens);
    if (removed != null && usage.percent >= minPercent) {
        const { reduction } = hintReductionGoal(usage.percent);
        text += removed >= reduction
            ? ` This meets the reduction goal of ${formatPercent(reduction)}.`
            : ` This removes about ${formatPercent(removed)}, below the goal of ${formatPercent(reduction)}.` +
                " Run context_timeline, then call context_compact again to an older anchor or root to remove more.";
    }
    return text;
};

/**
 * Record one compact range at the end of the requesting step. turn_end runs after
 * every result is persisted and before steering or the next request. The context
 * hook applies the range on each request, keeping tool calls and results paired.
 */
const planCompaction = (
    sm: ReadonlySessionManager,
    request: PendingCompactRequest,
    event: Pick<TurnEndEvent, "message" | "toolResults">,
    usage: ContextUsage | undefined,
    minPercent: number,
): { entries: SessionBoundaryDraft[]; details: CompactionDetails } | { error: string } => {
    const { projection, index: targetIndex, reason } = locateContextTarget(sm, request.targetId, request.root);
    if (reason) return { error: "the target is no longer in the current conversation." };

    const { folded, keptCalls, keepToolResultsOf } = collectFold(projection, targetIndex);
    const foldedTokens = folded.reduce((sum, entry) => sum + estimateHistoryTokens(entry), 0);

    const calls = new Map<string, ToolCall>();
    if (event.message.role === "assistant") {
        for (const block of event.message.content) if (block.type === "toolCall") calls.set(block.id, block);
    }
    const retained = event.toolResults.filter((result) => !isManagementResult(result));
    const label = (result: ToolResultMessage) => {
        const call = calls.get(result.toolCallId);
        // Script source is not output; other calls need their arguments to be interpretable.
        const args = call && result.toolName !== "codemode" ? ` ${truncate(JSON.stringify(call.arguments), 300)}` : "";
        return `[${result.toolName}${args}]${result.isError ? " (error)" : ""}`;
    };
    const backup = request.backupCheckpoint ? ` (backup checkpoint: ${request.backupCheckpoint})` : "";
    const outcome = compactOutcomeText(usage, folded.length, foldedTokens, minPercent);
    const content: (TextContent | ImageContent)[] = [{
        type: "text",
        text: `context_compact complete. Your previous conversation after ${request.target} was summarized${backup}. ${outcome} Read the handoff summary to understand your new state.\n\n${request.summary}`,
    }];
    if (retained.length) {
        content.push({ type: "text", text: "\n\nOutput from tool calls that already completed together with context_compact. Do not rerun their completed operations. The handoff summary above covers earlier history, not this output." });
        for (const result of retained) {
            content.push({ type: "text", text: `\n${label(result)}\n` }, ...result.content);
        }
    }
    content.push({ type: "text", text: "\n\nExecute the Next Step from the summary." });

    const details: CompactionDetails = {
        target: request.target, targetId: request.targetId, requestEntryId: request.requestEntryId,
        summary: request.summary, folded: folded.length,
        foldedTokens,
        retained: retained.length, backupCheckpoint: request.backupCheckpoint,
        range: {
            afterId: request.root ? null : request.targetId,
            throughId: sm.getLeafId()!,
            ...(keepToolResultsOf && keptCalls.size ? { keepToolResultsOf } : {}),
        },
    };
    return {
        entries: [
            { type: "custom_message", customType: CompactionSummaryType, content, display: true, details },
        ],
        details,
    };
};

export default function (pi: ExtensionAPI) {
    let pendingCompact: PendingCompactRequest | null = null;
    let hintConfig: HintConfig = DEFAULT_HINT_CONFIG;
    let hintThreshold = initialHintThreshold(hintConfig);
    let milestonePending = false;

    const notice = (text: string): SessionBoundaryDraft => ({
        type: "custom_message", customType: PiContextCustomMessageType, content: text, display: false,
    });

    pi.on("session_shutdown", () => {
        pendingCompact = null;
        milestonePending = false;
    });

    pi.on("session_start", (_event, ctx) => {
        hintConfig = loadHintConfig();
        hintThreshold = initialHintThreshold(hintConfig);
        milestonePending = false;
        const hasSkill = ctx.sessionManager.getBranch().some((entry) =>
            (entry.type === "custom" || entry.type === "custom_message") && entry.customType === SkillMessageType);
        if (!hasSkill) pi.appendEntry(SkillMessageType, { version: 1 });
    });

    pi.on("session_compact", () => {
        hintThreshold = initialHintThreshold(hintConfig);
    });

    pi.on("context_with_system", (event, ctx) => {
        const filtered = filterHintMessages(filterCompactionMessages(ctx.sessionManager, event.messages));
        const changed = filtered !== event.messages;
        const hasLegacySkill = filtered.some((message) =>
            message.role === "custom" && message.customType === SkillMessageType);
        if (hasLegacySkill) return changed ? { messages: filtered } : undefined;
        if (!SkillText) return changed ? { messages: filtered } : undefined;
        const skillMessage = {
            role: "custom" as const,
            customType: SkillMessageType,
            content: SkillText,
            display: false,
            timestamp: 0,
        };
        const firstVisible = filtered.findIndex((message) => message.role !== "system");
        const index = firstVisible < 0 ? filtered.length : firstVisible;
        return {
            messages: [...filtered.slice(0, index), skillMessage, ...filtered.slice(index)],
        };
    });
    pi.on("session_before_compact", (event, ctx) => {
        // Pi checks the threshold before the context hook hides folded history.
        if (event.reason === "threshold") {
            const raw = ctx.getContextUsage();
            const visible = getCompactionContextUsage(ctx.sessionManager, raw);
            if (raw?.tokens != null && visible?.tokens != null) {
                const threshold = raw.contextWindow - event.preparation.settings.reserveTokens;
                if (raw.tokens > threshold && visible.tokens <= threshold) return { cancel: true };
            }
        }
        filterNativeCompaction(ctx.sessionManager, event);
    });

    pi.registerCommand("acm", {
        description: "Compatibility command: agentic context management is always enabled",
        handler: async (args, ctx) => {
            if (args) pi.sendUserMessage(args, { deliverAs: "followUp" });
            else ctx.ui.notify("Agentic Context Management is always enabled.", "info");
        }
    });

    registerContextSettingsCommand(pi, () => hintConfig, (config) => {
        hintConfig = config;
        hintThreshold = initialHintThreshold(hintConfig);
    });

    pi.registerMessageRenderer<CompactionDetails>(CompactionSummaryType, (message, { expanded, outputPad }, theme) => {
        const details = message.details;
        const title = theme.fg("accent", theme.bold("Context compacted")) + (details
            ? theme.fg("muted", ` to ${details.target} · ${details.folded} entries (~${formatTokens(details.foldedTokens)} tokens)` +
                (details.retained ? ` · kept ${details.retained} tool outputs` : "") +
                (details.backupCheckpoint ? ` · backup: ${details.backupCheckpoint}` : ""))
            : "");
        // Summaries can run to hundreds of lines: collapse to the title like Pi's own compaction summary.
        const body = expanded
            ? "\n" + (typeof message.content === "string" ? message.content
                : message.content.map((block) => block.type === "text" ? block.text : "[image]").join(""))
            : theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
        const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
        box.addChild(new Text(title + body, 0, 0));
        return box;
    });

    pi.registerTool({
        name: "context_checkpoint",
        label: "Context Checkpoint",
        description: ContextCheckpointDescription,
        promptGuidelines: [
            "Name phase boundaries with context_checkpoint using <scope>-start and <scope>-done. Use context_timeline to find a checkpoint before choosing it as a context_compact target.",
        ],
        parameters: ContextCheckpointParams,
        async execute(_id, params: Static<typeof ContextCheckpointParams>, _signal, _onUpdate, ctx) {
            const sm = ctx.sessionManager;
            const nameError = checkpointNameError(sm, params.name, pendingCompact?.backupCheckpoint);
            if (nameError) throw new Error(nameError);

            let id = params.target ? resolveTargetId(sm, params.target) : undefined;
            if (!id) {
                // Default to the newest entry, usually the requesting assistant message.
                // Results of context tools describe management traffic, not task state.
                const branch = sm.getBranch();
                for (let i = branch.length - 1; i >= 0 && !id; i--) {
                    const entry = branch[i];
                    if (entry.type === "message" && entry.message.role === "toolResult" && isInternal(entry.message.toolName)) continue;
                    id = entry.id;
                }
                id ??= sm.getLeafId() ?? "";
            }
            if (!sm.getEntry(id)) {
                throw new Error(`Target ${params.target ?? id} was not found; use a checkpoint name or an entry ID from context_timeline.`);
            }
            // Pi keeps one label per entry: relabeling would silently remove a checkpoint.
            const existingName = sm.getLabel(id);
            if (existingName) {
                throw new Error(`Entry ${id} already has checkpoint '${existingName}'. Use that checkpoint or choose another target.`);
            }

            pi.setLabel(id, params.name);
            if (parseCheckpointPhase(params.name)?.phase === "done") milestonePending = true;
            return {
                content: [{
                    type: "text",
                    text: `Created checkpoint '${params.name}' at ${id}.`
                }],
                details: {}
            };
        },
    });

    registerContextTimeline(pi);

    pi.registerTool({
        name: "context_compact",
        label: "Context Compact",
        description: ContextCompactDescription,
        promptGuidelines: [
            "Treat every context change as a handoff to a new agent. Write a complete statefulness update and handoff before every context change. Do not call context_compact with a vague summary.",
            "Use context_timeline before context_compact, then choose the oldest anchor whose state the summary can carry. context_compact removes every entry after its target, so a recent anchor removes little. When a context hint gives a reduction goal or the user asks to reduce context, check the reported usage and call context_compact again to an older anchor or root if the goal is not met.",
        ],
        parameters: ContextCompactParams,
        async execute(toolCallId, params: Static<typeof ContextCompactParams>, _signal, _onUpdate, ctx) {
            const sm = ctx.sessionManager;
            const branch = sm.getBranch();
            const requestEntryId = findCompactRequest(branch, toolCallId);
            if (!requestEntryId) {
                throw new Error("context_compact: cannot locate the requesting tool call in session history.");
            }
            // Parallel or repeated requests in one step are ambiguous: cancel both.
            if (pendingCompact?.requestEntryId === requestEntryId) {
                pendingCompact.invalidated = true;
                throw new Error("context_compact: only one compact request is allowed at a time; neither request will compact.");
            }
            const root = isRootTarget(params.target);
            const targetId = resolveTargetId(sm, params.target);
            if (!sm.getEntry(targetId)) {
                throw new Error(`context_compact: target ${params.target} was not found; use a checkpoint name, an entry ID from context_timeline, or root.`);
            }
            const targetIndex = branch.findIndex((entry) => entry.id === targetId);
            if (targetIndex < 0 || targetIndex >= branch.findIndex((entry) => entry.id === requestEntryId)) {
                throw new Error(`context_compact: target ${params.target} is not earlier in the current conversation; choose a checkpoint from context_timeline or root.`);
            }
            // Folded targets would also drop the summary that covers them; targets before
            // Pi's native kept range lost their prefix. Both share one remedy and wording.
            const located = locateContextTarget(sm, targetId, root);
            if (located.reason) {
                throw new Error(`context_compact: target ${params.target} is inside history that was already compacted; choose a later checkpoint from context_timeline or root.`);
            }
            // Validate now so the label cannot fail or duplicate a name after folding.
            const backupError = params.backupCheckpoint ? checkpointNameError(sm, params.backupCheckpoint) : undefined;
            if (backupError) throw new Error(`context_compact: backupCheckpoint: ${backupError}`);
            const { folded } = collectFold(located.projection, located.index);
            const foldedTokens = folded.reduce((sum, entry) => sum + estimateHistoryTokens(entry), 0);
            const usage = getCompactionContextUsage(sm, ctx.getContextUsage());
            pendingCompact = { ...params, targetId, root, requestEntryId };
            return {
                content: [{
                    type: "text",
                    text: compactStartText(params.target, folded.length, foldedTokens, usage, hintConfig.minPercent),
                }],
                details: {},
            };
        },
    });

    pi.on("turn_end", async (event, ctx) => {
        const request = pendingCompact;
        pendingCompact = null;
        const milestone = milestonePending;
        milestonePending = false;
        const entries: SessionBoundaryDraft[] = [];
        const cancel = (reason: string, retry = true) => {
            ctx.ui.notify(`context_compact cancelled: ${reason}`, "warning");
            const next = retry ? " If still useful, inspect timeline and retry with an updated summary." : "";
            entries.push(notice(`context_compact cancelled: ${reason}\nNo compaction was applied; continue from the current path.${next}`));
        };
        if (request) {
            if (request.requestEntryId !== event.messageEntryId) cancel("the request did not complete normally.");
            else if (request.invalidated) cancel("more than one compact request was made.");
            // A tool step interrupted by the user still reports a completed assistant message.
            else if (ctx.signal?.aborted || event.outcome !== "completed") cancel("the request was interrupted.", false);
            else {
                const usage = getCompactionContextUsage(ctx.sessionManager, ctx.getContextUsage());
                const usageBefore = formatContextUsage(usage);
                const plan = planCompaction(ctx.sessionManager, request, event, usage, hintConfig.minPercent);
                if ("error" in plan) cancel(plan.error);
                else {
                    if (request.backupCheckpoint) {
                        pi.setLabel(event.toolResultEntryIds.at(-1) ?? event.messageEntryId, request.backupCheckpoint);
                    }
                    const { details } = plan;
                    ctx.ui.notify([
                        `Compacted to ${details.target} (${details.folded} entries, ~${formatTokens(details.foldedTokens)} tokens)` +
                            (details.retained ? `, kept ${details.retained} tool outputs` : ""),
                        `Context usage before: ${usageBefore}`,
                        `Backup checkpoint created: ${details.backupCheckpoint || "none"}`,
                    ].join("\n"), "info");
                    hintThreshold = initialHintThreshold(hintConfig);
                    return { entries: [...event.entries, ...entries, ...plan.entries], continue: true };
                }
            }
        }
        const usage = getCompactionContextUsage(ctx.sessionManager, ctx.getContextUsage());
        const hint = planHint(usage, hintThreshold, hintConfig);
        hintThreshold = hint.nextThreshold;
        let hintBody = hint.send ? hint.text : undefined;
        if (!hintBody && milestone && hintConfig.enabled && usage?.percent != null && usage.percent >= hintConfig.minPercent) {
            hintBody = hintText(usage);
        }
        if (hintBody) {
            entries.push({ type: "custom_message", customType: HintMessageType, content: hintBody, display: false });
        }
        if (!entries.length) return;
        return { entries: [...event.entries, ...entries] };
    });

    // turn_end consumes every request; one left here never reached its step boundary.
    pi.on("agent_end", async (_event, ctx) => {
        if (!pendingCompact) return;
        pendingCompact = null;
        ctx.ui.notify("context_compact cancelled: the request did not complete normally.", "warning");
        pi.sendMessage({
            customType: PiContextCustomMessageType,
            content: "context_compact cancelled: the request did not complete normally.\nNo compaction was applied; continue from the current path.",
            display: false,
        }, { deliverAs: "nextTurn" });
    });
}
