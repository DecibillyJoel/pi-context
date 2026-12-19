import assert from "node:assert/strict";
import test from "node:test";
import { bumpForkVersion } from "../scripts/bump-fork-version.mjs";

test("bumpForkVersion starts a fork series from an upstream release", () => {
    assert.equal(bumpForkVersion("2.3.0"), "2.3.1-fork.1");
});

test("bumpForkVersion raises the fork counter", () => {
    assert.equal(bumpForkVersion("2.3.1-fork.1"), "2.3.1-fork.2");
});

test("bumpForkVersion raises a multi-digit fork counter", () => {
    assert.equal(bumpForkVersion("2.3.1-fork.9"), "2.3.1-fork.10");
});
