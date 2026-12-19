import { readFileSync } from "node:fs";

/** The context-management skill text, or empty when the skill file is missing. */
let SkillText = "";
try {
    SkillText = readFileSync(new URL("../skills/context-management/SKILL.md", import.meta.url), "utf8").trim();
} catch {
    // A missing skill file keeps the context tools usable without the injection.
}

export { SkillText };
