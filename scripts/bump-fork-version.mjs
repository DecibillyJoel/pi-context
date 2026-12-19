// Raise the pi-context fork version.
//
// The version rule keeps the upstream base and raises the fork counter:
// - an upstream release such as 2.3.0 starts a new series at 2.3.1-fork.1
// - a fork version such as 2.3.1-fork.9 becomes 2.3.1-fork.10
//
// Usage as a script: node scripts/bump-fork-version.mjs
// The script updates package.json in the repository root and prints the new
// version.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const root = join(dirname(scriptPath), "..");
const manifestPath = join(root, "package.json");

export function bumpForkVersion(version) {
    const clean = String(version).trim().replace(/^v/, "");

    const fork = /^(\d+)\.(\d+)\.(\d+)-fork\.(\d+)$/.exec(clean);
    if (fork) {
        const [, major, minor, patch, counter] = fork;
        return `${major}.${minor}.${patch}-fork.${Number(counter) + 1}`;
    }

    const upstream = /^(\d+)\.(\d+)\.(\d+)$/.exec(clean);
    if (upstream) {
        const [, major, minor, patch] = upstream;
        return `${major}.${minor}.${Number(patch) + 1}-fork.1`;
    }

    throw new Error(`bump-fork-version: invalid version ${version}`);
}

function isMain() {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        return realpathSync(entry) === realpathSync(scriptPath);
    } catch {
        return false;
    }
}

if (isMain()) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const next = bumpForkVersion(manifest.version ?? "0.0.0");
    manifest.version = next;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(next);
}
