import type { DependencyUxState, RenderReadinessStatus } from "./dependencyContracts.js";
import type { ProjectExternalAllowlistEntry } from "./egressContracts.js";
import type { FpsFraction, RenderFormat, RenderQuality } from "./renderContracts.js";

export const MFPROJ_EXTENSION = ".mfproj" as const;
export const MFPROJ_MANIFEST_FILENAME = "mfproj.manifest.json" as const;
export const MFPROJ_SCHEMA_VERSION = 2 as const;
export const MAX_COMPOSITIONS_PER_PROJECT = 100 as const;

export type CompositionRenderStatus =
  | "ready"
  | "queued"
  | "rendering"
  | "rendered"
  | "failed"
  | "cancelled";

export const MFPROJ_SHA256_INTEGRITY_NOTE =
  "Manifest SHA-256 hashes detect accidental corruption or unmanifested content edits; because .mfproj archives are unsigned, hashes are NOT cryptographic signatures, authentication, or provenance proof.";

export type ProjectErrorCode =
  | "PROJECT_UNSUPPORTED_VERSION"
  | "PROJECT_INVALID_MANIFEST"
  | "PROJECT_INTEGRITY_MISMATCH"
  | "PROJECT_CONTENT_LIMIT_EXCEEDED"
  | "PROJECT_TOO_MANY_COMPOSITIONS"
  | "PROJECT_UNSAFE_PATH"
  | "PROJECT_MULTIPLE_COMPOSITIONS_UNSUPPORTED"
  | "PROJECT_WRITE_FAILED"
  | "MISSING_LOCAL_ASSET";

export class ProjectArchiveError extends Error {
  readonly code: ProjectErrorCode;

  constructor(code: ProjectErrorCode, message: string) {
    super(message);
    this.name = "ProjectArchiveError";
    this.code = code;
  }
}

export interface ProjectExportSettings {
  format: RenderFormat;
  quality: RenderQuality;
  /**
   * "source" when using the composition's metadata FPS,
   * "explicit" when user chose an Export FPS preset,
   * "unset" when source FPS is Unknown and user has not yet chosen Export FPS.
   */
  fpsMode: "source" | "explicit" | "unset";
  fps: FpsFraction | null;
  crf: number | null;
}

export interface ProjectCompositionRecord {
  compositionId: string;
  title: string;
  importKind: "html" | "paste" | "folder" | "zip";
  entryFile: string;
  contentRoot: string;
  workingCopyModified: boolean;
  sourceDigestSha256: string | null;
  fileSha256ByRelPath: Record<string, string>;
  exportSettings: ProjectExportSettings;
}

export interface MfProjManifestV2 {
  schemaVersion: 1 | 2;
  appVersion: string;
  createdAtIso: string;
  updatedAtIso: string;
  projectTitle: string;
  activeCompositionId: string;
  compositions: ProjectCompositionRecord[];
  externalAllowlist?: ProjectExternalAllowlistEntry[];
  allowlistDigestSha256?: string | null;
}

export type MfProjManifestV1 = MfProjManifestV2;

export interface ProjectSessionSummary {
  hasSavedTarget: boolean;
  projectFileName: string | null;
  projectTitle: string;
  schemaVersion: number;
  compositionId: string;
  isDirty: boolean;
  lastSavedAtIso: string | null;
  saveWarnings: string[];
}

export interface HtmlCandidateEntry {
  relPath: string;
  proposedTitle: string;
  classification: "standalone" | "partial_review";
  defaultSelected: boolean;
  preflightOk: boolean;
  needsDependencyResolution?: boolean;
  reason: string | null;
  blockerCodes: string[];
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: FpsFraction | null;
}

export interface BatchImportProgressEvent {
  operationId: string;
  completed: number;
  total: number;
  currentLabel: string;
  status: "processing" | "done";
}

export interface BatchImportItemResult {
  sourceLabel: string;
  candidateRelPath?: string;
  status:
    | "imported"
    | "preflight_blocked"
    | "missing_asset"
    | "unsupported_candidate"
    | "security_error"
    | "quota_exceeded";
  ok: boolean;
  compositionId?: string;
  title?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface CompositionWorkspaceSummary {
  projectId: string;
  compositionId: string;
  title: string;
  entryFile: string;
  sourceHint: string;
  importKind: "html" | "paste" | "folder" | "zip";
  sourceMode: "original_file" | "working_copy";
  workingCopyModified: boolean;
  preflightOk: boolean;
  blockerCount: number;
  warningCount: number;
  analyzerFindingCount: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: FpsFraction | null;
  totalFrames: number | null;
  exportSettings: ProjectExportSettings;
  isDirty: boolean;
  activeJobIds: string[];
  queuedJobIds: string[];
  renderStatus?: CompositionRenderStatus;
  dependencySummary?: {
    primaryUxState: DependencyUxState;
    renderReadiness: RenderReadinessStatus;
    hasPortableLock: boolean;
    unresolvedCount: number;
  };
}

export interface ProjectWorkspaceSnapshot {
  projectId: string;
  hasSavedTarget: boolean;
  projectFileName: string | null;
  projectTitle: string;
  schemaVersion: number;
  activeCompositionId: string | null;
  isDirty: boolean;
  lastSavedAtIso: string | null;
  saveWarnings: string[];
  compositions: CompositionWorkspaceSummary[];
  externalAllowlist?: ProjectExternalAllowlistEntry[];
  allowlistDigestSha256?: string | null;
  externalConsentGranted?: boolean;
}
