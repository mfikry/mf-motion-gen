import fs from "node:fs";
import path from "node:path";

export const ONBOARDING_STATE_FILENAME = "studio-onboarding-v2.json" as const;

export interface PersistedOnboardingRecord {
  schemaVersion: 1;
  completed: boolean;
  completedAtIso: string | null;
  lastSeenAppVersion: string | null;
}

export function resolveOnboardingStatePath(baseDir: string): string {
  return path.join(baseDir, ONBOARDING_STATE_FILENAME);
}

/**
 * Reads persisted first-run guided tour completion state from Main's userData directory.
 * Defaults cleanly to `{ completed: false }` when missing or malformed so new installs always see the tour.
 */
export function readOnboardingRecord(baseDir: string): PersistedOnboardingRecord {
  const filePath = resolveOnboardingStatePath(baseDir);
  if (!fs.existsSync(filePath)) {
    return {
      schemaVersion: 1,
      completed: false,
      completedAtIso: null,
      lastSeenAppVersion: null,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PersistedOnboardingRecord> | null;
    if (!raw || typeof raw !== "object" || raw.completed !== true) {
      return {
        schemaVersion: 1,
        completed: false,
        completedAtIso: null,
        lastSeenAppVersion: null,
      };
    }
    return {
      schemaVersion: 1,
      completed: true,
      completedAtIso: typeof raw.completedAtIso === "string" ? raw.completedAtIso : new Date().toISOString(),
      lastSeenAppVersion: typeof raw.lastSeenAppVersion === "string" ? raw.lastSeenAppVersion : null,
    };
  } catch {
    return {
      schemaVersion: 1,
      completed: false,
      completedAtIso: null,
      lastSeenAppVersion: null,
    };
  }
}

/**
 * Atomically marks the first-run guided tour as completed on disk.
 */
export function writeOnboardingCompleted(
  baseDir: string,
  appVersion: string | null
): PersistedOnboardingRecord {
  const filePath = resolveOnboardingStatePath(baseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const record: PersistedOnboardingRecord = {
    schemaVersion: 1,
    completed: true,
    completedAtIso: new Date().toISOString(),
    lastSeenAppVersion: appVersion,
  };
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
  return record;
}
