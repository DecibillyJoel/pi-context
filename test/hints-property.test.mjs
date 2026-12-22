import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";

import { nextHintState, normalizeHintConfig } from "../dist/hints.js";

const rawConfig = fc.record(
    {
        enabled: fc.anything(),
        intervalPercent: fc.anything(),
        minPercent: fc.anything(),
    },
    { requiredKeys: [] },
);

test("normalizeHintConfig always yields a valid hint config", () => {
    fc.assert(
        fc.property(fc.anything(), (raw) => {
            const config = normalizeHintConfig(raw);
            assert.equal(typeof config.enabled, "boolean");
            assert.ok(config.intervalPercent > 0 && config.intervalPercent <= 100);
            assert.ok(config.minPercent >= 0 && config.minPercent <= 100);
        }),
    );
});

test("nextHintState advances the threshold past the current percent when it sends", () => {
    const config = fc.record({
        enabled: fc.constant(true),
        intervalPercent: fc.integer({ min: 1, max: 100 }),
        minPercent: fc.integer({ min: 0, max: 100 }),
    });
    fc.assert(
        fc.property(config, fc.integer({ min: 0, max: 400 }), (cfg, percent) => {
            const { send, nextThreshold } = nextHintState(percent, cfg.minPercent, cfg);
            assert.equal(send, percent >= cfg.minPercent);
            if (send) {
                assert.ok(nextThreshold > percent);
            }
        }),
    );
});
