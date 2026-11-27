import type { FpsFraction, RenderFormat, RenderQuality } from "./renderContracts.js";

export const MFPROJ_EXTENSION = ".mfproj" as const;
export const MFPROJ_MANIFEST_FILENAME = "mfproj.manifest.json" as const;
export const MFPROJ_SCHEMA_VERSION = 1 as const;

export const MFPROJ_SHA256_INTEGRITY_NOTE =
  "Manifest SHA-256 hashes detect accidental corruption or unmanifested content edits; because .mfproj archives are unsigned, hashes are NOT cryptographic signatures, authentication, or provenance proof.";

export type ProjectErrorCode =
  | "PROJECT_UNSUPPORTED_VERSION"
  | "PROJECT_INVALID_MANIFEST"
  | "PROJECT_INTEGRITY_MISMATCH"
  | "PROJECT_CONTENT_LIMIT_EXCEEDED"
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

export interface MfProjManifestV1 {
  schemaVersion: 1;
  appVersion: string;
  createdAtIso: string;
  updatedAtIso: string;
  projectTitle: string;
  activeCompositionId: string;
  compositions: ProjectCompositionRecord[];
}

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
