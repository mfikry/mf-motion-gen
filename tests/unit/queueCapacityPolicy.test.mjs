import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import {
  DEFAULT_QUEUE_CAPACITY,
  GIB_BYTES,
  MAX_QUEUE_CAPACITY,
  MIN_QUEUE_CAPACITY,
  resolveQueueCapacityPolicy,
  resolveStartupQueueCapacityFromOs,
} from "../../dist/main/render/queueCapacityPolicy.js";

const GiB = (n) => n * GIB_BYTES;

describe("Startup Adaptive Queue Capacity Policy", () => {
  it("resolves exact RAM & Free RAM tiers across all documented boundary thresholds", () => {
    const cases = [
      // < 8 GiB total RAM -> always 16
      { total: GiB(4), free: GiB(3), expectedCap: 16, tier: "low_total_ram_under_8gb" },
      { total: GiB(8) - 1, free: GiB(4), expectedCap: 16, tier: "low_total_ram_under_8gb" },

      // Free RAM < 2 GiB (with total >= 8 GiB) -> 16
      { total: GiB(8), free: GiB(2) - 1, expectedCap: 16, tier: "low_free_ram_under_2gb" },
      { total: GiB(16), free: GiB(1.5), expectedCap: 16, tier: "low_free_ram_under_2gb" },
      { total: GiB(64), free: GiB(1), expectedCap: 16, tier: "low_free_ram_under_2gb" },

      // 8 GiB .. < 16 GiB with free >= 2 GiB -> 24
      { total: GiB(8), free: GiB(2), expectedCap: 24, tier: "tier_8gb_to_16gb" },
      { total: GiB(12), free: GiB(5), expectedCap: 24, tier: "tier_8gb_to_16gb" },
      { total: GiB(16) - 1, free: GiB(2), expectedCap: 24, tier: "tier_8gb_to_16gb" },

      // 16 GiB .. < 32 GiB -> 32 when free >= 4 GiB, else fallback 16
      { total: GiB(16), free: GiB(4), expectedCap: 32, tier: "tier_16gb_to_32gb" },
      { total: GiB(24), free: GiB(10), expectedCap: 32, tier: "tier_16gb_to_32gb" },
      { total: GiB(32) - 1, free: GiB(4), expectedCap: 32, tier: "tier_16gb_to_32gb" },
      { total: GiB(16), free: GiB(4) - 1, expectedCap: 16, tier: "low_free_ram_under_4gb" },
      { total: GiB(24), free: GiB(2.5), expectedCap: 16, tier: "low_free_ram_under_4gb" },

      // >= 32 GiB -> 48 when free >= 8 GiB, else fallback 16
      { total: GiB(32), free: GiB(8), expectedCap: 48, tier: "tier_32gb_plus" },
      { total: GiB(64), free: GiB(20), expectedCap: 48, tier: "tier_32gb_plus" },
      { total: GiB(128), free: GiB(64), expectedCap: 48, tier: "tier_32gb_plus" },
      { total: GiB(32), free: GiB(8) - 1, expectedCap: 16, tier: "low_free_ram_under_8gb" },
      { total: GiB(64), free: GiB(5), expectedCap: 16, tier: "low_free_ram_under_8gb" },
    ];

    for (const tc of cases) {
      const d = resolveQueueCapacityPolicy({
        totalMemoryBytes: tc.total,
        freeMemoryBytes: tc.free,
      });
      assert.equal(
        d.capacity,
        tc.expectedCap,
        `total=${tc.total}, free=${tc.free}: expected capacity=${tc.expectedCap}, got ${d.capacity} (${d.policyTier})`
      );
      assert.equal(d.policyTier, tc.tier);
      assert.ok(d.capacity >= MIN_QUEUE_CAPACITY && d.capacity <= MAX_QUEUE_CAPACITY);
    }
  });

  it("falls back cleanly to 16 on invalid, NaN, zero, negative, infinite, or inconsistent memory values", () => {
    const invalidInputs = [
      { totalMemoryBytes: 0, freeMemoryBytes: GiB(4) },
      { totalMemoryBytes: GiB(16), freeMemoryBytes: 0 },
      { totalMemoryBytes: -1, freeMemoryBytes: GiB(2) },
      { totalMemoryBytes: GiB(16), freeMemoryBytes: -5 },
      { totalMemoryBytes: Number.NaN, freeMemoryBytes: GiB(4) },
      { totalMemoryBytes: GiB(16), freeMemoryBytes: Number.POSITIVE_INFINITY },
      { totalMemoryBytes: Number.NEGATIVE_INFINITY, freeMemoryBytes: GiB(4) },
      // Impossible reading: free > total
      { totalMemoryBytes: GiB(16), freeMemoryBytes: GiB(20) },
      // Non-number runtime coercion guards
      { totalMemoryBytes: undefined, freeMemoryBytes: GiB(4) },
      { totalMemoryBytes: GiB(16), freeMemoryBytes: null },
    ];

    for (const input of invalidInputs) {
      const decision = resolveQueueCapacityPolicy(input);
      assert.equal(decision.capacity, DEFAULT_QUEUE_CAPACITY);
      assert.equal(decision.policyTier, "fallback_invalid_memory");
      assert.ok(decision.fallbackReason && decision.fallbackReason.length > 0);
    }
  });

  it("produces deterministic output independent of CPU cores and stays within [16, 48]", () => {
    const d1 = resolveQueueCapacityPolicy({ totalMemoryBytes: GiB(32), freeMemoryBytes: GiB(12) });
    const d2 = resolveQueueCapacityPolicy({ totalMemoryBytes: GiB(32), freeMemoryBytes: GiB(12) });
    assert.deepEqual(d1, d2);
    assert.equal("cpuCores" in d1, false, "Policy must not depend on or expose CPU core tiers");
  });

  it("probes host OS RAM cleanly at startup via resolveStartupQueueCapacityFromOs()", () => {
    const startupDecision = resolveStartupQueueCapacityFromOs();
    assert.ok(Number.isInteger(startupDecision.capacity));
    assert.ok(
      [16, 24, 32, 48].includes(startupDecision.capacity),
      `Unexpected capacity tier: ${startupDecision.capacity}`
    );
    assert.ok(startupDecision.totalMemoryBytes > 0);
    assert.ok(startupDecision.freeMemoryBytes > 0);
    assert.ok(startupDecision.totalMemoryBytes >= startupDecision.freeMemoryBytes);
    assert.ok(os.totalmem() > 0);
  });
});
