import os from "node:os";

export const GIB_BYTES = 1024 * 1024 * 1024;
export const MIN_QUEUE_CAPACITY = 16 as const;
export const DEFAULT_QUEUE_CAPACITY = 16 as const;
export const MAX_QUEUE_CAPACITY = 48 as const;

export type QueueCapacityPolicyTier =
  | "fallback_invalid_memory"
  | "fallback_os_probe_error"
  | "low_total_ram_under_8gb"
  | "low_free_ram_under_2gb"
  | "tier_8gb_to_16gb"
  | "tier_16gb_to_32gb"
  | "low_free_ram_under_4gb"
  | "tier_32gb_plus"
  | "low_free_ram_under_8gb";

export interface QueueCapacityPolicyInput {
  totalMemoryBytes: number;
  freeMemoryBytes: number;
}

export interface QueueCapacityDecision {
  capacity: number;
  totalMemoryBytes: number | null;
  freeMemoryBytes: number | null;
  policyTier: QueueCapacityPolicyTier;
  fallbackReason: string | null;
}

/**
 * Computes startup pending queue capacity deterministically from host physical & free RAM.
 * Capacity defines maximum PENDING jobs in RenderQueueManager (excluding the 1 active render worker).
 * Binary GiB (1 GiB = 1024^3 bytes) is used consistently; CPU core count is intentionally excluded.
 */
export function resolveQueueCapacityPolicy(
  input: QueueCapacityPolicyInput
): QueueCapacityDecision {
  const { totalMemoryBytes, freeMemoryBytes } = input;

  if (
    typeof totalMemoryBytes !== "number" ||
    typeof freeMemoryBytes !== "number" ||
    !Number.isFinite(totalMemoryBytes) ||
    !Number.isFinite(freeMemoryBytes) ||
    totalMemoryBytes <= 0 ||
    freeMemoryBytes <= 0
  ) {
    return {
      capacity: DEFAULT_QUEUE_CAPACITY,
      totalMemoryBytes: Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? totalMemoryBytes : null,
      freeMemoryBytes: Number.isFinite(freeMemoryBytes) && freeMemoryBytes > 0 ? freeMemoryBytes : null,
      policyTier: "fallback_invalid_memory",
      fallbackReason: "Memory values must be finite and greater than zero",
    };
  }

  if (freeMemoryBytes > totalMemoryBytes) {
    return {
      capacity: DEFAULT_QUEUE_CAPACITY,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "fallback_invalid_memory",
      fallbackReason: "Free memory cannot exceed total memory",
    };
  }

  if (totalMemoryBytes < 8 * GIB_BYTES) {
    return {
      capacity: MIN_QUEUE_CAPACITY,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "low_total_ram_under_8gb",
      fallbackReason: null,
    };
  }

  if (freeMemoryBytes < 2 * GIB_BYTES) {
    return {
      capacity: MIN_QUEUE_CAPACITY,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "low_free_ram_under_2gb",
      fallbackReason: "Free RAM below 2 GiB",
    };
  }

  if (totalMemoryBytes < 16 * GIB_BYTES) {
    return {
      capacity: 24,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "tier_8gb_to_16gb",
      fallbackReason: null,
    };
  }

  if (totalMemoryBytes < 32 * GIB_BYTES) {
    if (freeMemoryBytes >= 4 * GIB_BYTES) {
      return {
        capacity: 32,
        totalMemoryBytes,
        freeMemoryBytes,
        policyTier: "tier_16gb_to_32gb",
        fallbackReason: null,
      };
    }
    return {
      capacity: DEFAULT_QUEUE_CAPACITY,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "low_free_ram_under_4gb",
      fallbackReason: "Free RAM below 4 GiB for 16–32 GiB tier",
    };
  }

  // totalMemoryBytes >= 32 GiB
  if (freeMemoryBytes >= 8 * GIB_BYTES) {
    return {
      capacity: MAX_QUEUE_CAPACITY,
      totalMemoryBytes,
      freeMemoryBytes,
      policyTier: "tier_32gb_plus",
      fallbackReason: null,
    };
  }

  return {
    capacity: DEFAULT_QUEUE_CAPACITY,
    totalMemoryBytes,
    freeMemoryBytes,
    policyTier: "low_free_ram_under_8gb",
    fallbackReason: "Free RAM below 8 GiB for >= 32 GiB tier",
  };
}

/**
 * Probes host RAM once at Main Process startup via Node's os.totalmem() / os.freemem().
 * Safely falls back to DEFAULT_QUEUE_CAPACITY (16) if probing fails.
 */
export function resolveStartupQueueCapacityFromOs(): QueueCapacityDecision {
  try {
    const totalMemoryBytes = os.totalmem();
    const freeMemoryBytes = os.freemem();
    return resolveQueueCapacityPolicy({ totalMemoryBytes, freeMemoryBytes });
  } catch (err: unknown) {
    return {
      capacity: DEFAULT_QUEUE_CAPACITY,
      totalMemoryBytes: null,
      freeMemoryBytes: null,
      policyTier: "fallback_os_probe_error",
      fallbackReason: err instanceof Error ? err.message : String(err),
    };
  }
}
