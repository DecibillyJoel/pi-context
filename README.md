> **This is a fork of [ttttmr/pi-context](https://github.com/ttttmr/pi-context).** It adds compaction hints and skill injection. Install this fork:
>
> ```sh
> pi install git:github.com/DecibillyJoel/pi-context
> ```
>
> Fork releases use the tag `v<version>-fork.<n>`. The rest of this file is the original project documentation.

# Pi Context: Agentic Context Management for Pi

An Agentic Context Management tool that helps AI agents keep long conversations focused by maintaining a clean working set: checkpoint useful anchors, inspect the active history structure, and compact noisy completed paths into state summaries.

Inspired by kimi-cli d-mail, it brings lossless time travel to Pi's session tree.

For more on the design philosophy, see the [blog post](https://blog.xlab.app/p/51d26495/) ([中文版本](https://blog.xlab.app/p/6a966aeb/)).

## Naming migration note

Earlier versions used more Git-like names such as `context_tag`, `context_log`, and `context_checkout`.

Current versions intentionally use conversation-native names instead:
- `context_checkpoint`
- `context_timeline`
- `context_compact`

These tools manage **conversation history**, not repository state. They should not be treated as Git commands or as replacements for real `git tag`, `git log`, or `git checkout`. Context navigation does not modify or roll back files, running processes, browser state, tickets, databases, or remote services.

## Installation

```bash
pi install npm:pi-context
```

## Usage

### For Humans

ACM (**A**gentic **C**ontext **M**anagement) works automatically with Pi >= 1.2.0; no manual `/acm` is required.

`/acm` and `/acm <task>` remain available for compatibility.

After a compaction the transcript shows a one-line "Context compacted" message (press `ctrl+o` to expand the handoff summary); earlier messages stay visible, and the backup checkpoint (or `/tree`) returns to the original context.

If Pi shows “Auto-compaction cancelled” immediately after `context_compact`, the new summary already brought the estimated context within Pi's limit. The agent continues without generating a second summary. You can still run `/compact` manually.

### Compaction hints and skill injection (fork)

The fork adds skill injection. The extension reads `skills/context-management/SKILL.md` at load time. On the first session start it appends one `pi-context-skill` marker entry. On each request it prepends the skill text before the first user message. The skill text is not part of the session tree. Compaction cannot see or count it. A session with an old `pi-context-skill` custom message does not get a second copy.

The fork adds context hints. At the end of a turn the extension checks the visible context usage. The hint gives the used percent, the token counts, and a reduction goal. The reduction goal is `30% + usage / 2`. The goal is the share of the current context to remove. For example, at 20% usage the goal is 40%, so the target usage is 12%. The wording follows the usage: soft below 20%, imperative from 20% to 40%, and strong above 40%. The hint is wrapped in `<context-reminder>` tags. When a new hint appears, older hints stay in the session file but leave the model request. The extension also sends a hint after a `context_checkpoint` name that ends in `-done`, when usage is at or above `minPercent`. A hint is hidden and counts as zero history tokens. A turn that commits a compaction sends no hint.

A committed compaction reports the replaced entries, the tokens, the usage before, and the estimated usage after, in the model-visible summary message. When usage is at or above `minPercent`, the message also states the reduction goal and tells the agent to compact again to an older anchor when the goal is not met. The `context_compact` tool result gives the same target estimate before the fold.

Run `/pi-context` to change hint settings or open the context dashboard. The menu rows are `Dashboard`, `Hints: on/off`, `Hint interval: N%`, `Hint minimum: N%`, `Reset to defaults`, and `Done`. A saved change applies to the current session immediately.

Set the hint values in `settings.json` in the agent directory (`$PI_CODING_AGENT_DIR/settings.json`, or `~/.pi/agent/settings.json`):

```json
{
  "piContext": {
    "hints": {
      "enabled": true,
      "intervalPercent": 12,
      "minPercent": 18
    }
  }
}
```

Default values are `enabled: true`, `intervalPercent: 12`, and `minPercent: 18`. A missing or invalid value uses the default. `intervalPercent` must be greater than 0 and at most 100. `minPercent` must be from 0 to 100.

The hint grid starts at `minPercent` and adds `intervalPercent`. With the defaults, hints send at 18%, then 30%, 42%, 54%, and so on. A jump across several grid points sends one hint. The threshold resets to `minPercent` when usage falls below `minPercent`, on session start, and after compaction. `enabled: false` stops hints. Skill injection still runs.

### Checkpoint naming and timeline estimates

Use checkpoint names ending in `-start`, `-done`, `-pivot`, `-pause`, or `-resume` to declare a task or phase change, keeping the scope prefix consistent within a phase's lifecycle (for example `parser-investigation-start` → `parser-investigation-done`). Other names remain valid ordinary anchors. Timeline displays the parsed phase next to each label, folds hidden intervals with message counts and approximate tokens using Pi's heuristic, marks already-compacted history (it cannot be a compact target), and marks off-path summaries. Interval estimates describe historical content, exclude internal context-management traffic, and are not exact current-model occupancy or reclaimable space.

Run `/pi-context`, then select `Dashboard`, to inspect context-window usage and token distribution (similar to `claude code /context`).

```bash
/pi-context
```

![](img/context.png)

### Session analysis (repository checkout)

Generate an offline token timeline from a saved Pi session, with checkpoint markers, compaction events, cumulative usage, and an explicitly simulated threshold-only comparison:

```bash
npm run analyze:session -- /path/to/session.jsonl --out /path/to/report
```

Open `report/session-token-chart.html` in a browser. See [session analysis documentation](tools/session-analysis/README.md) for snapshot cutoffs, simulation parameters, measurement limits, and privacy notes. This developer tool is not included in the npm extension package.

### For Agents

This extension adds the `context-management` skill, which guides agents to keep the active conversation as the smallest sufficient working set for the next step. It includes three core tools:

1. **🔖 Anchor (`context_checkpoint`)**
   Label a meaningful conversation node with a unique semantic checkpoint name, such as `parser-investigation-start` and `parser-investigation-done`.

2. **📊 Inspect (`context_timeline`)**
   View the active path as a structural map of checkpoints, summaries/compactions, branch points, user turns, and current position. Use it when orientation or compact target selection depends on history shape.

3. **⏪ Compact (`context_compact`)**
   Compact the conversation after an earlier checkpoint, history node, or `root` into a summarized continuation. Compaction creates a successor agent that sees only the resulting model context. The summary is the statefulness update and handoff for that successor. It should restore the useful state after the target: current task, decisions, external side effects such as changed files or remote updates, validation state, source anchors, and the explicit next step.

## Development

Contributor guidance lives in [AGENTS.md](AGENTS.md) (commands, structure, conventions) and [docs/compaction.md](docs/compaction.md) (how compaction works and why). Test instructions are in [test/test.md](test/test.md).
