import fs from "node:fs";
import path from "node:path";
import type {
  PreflightResult,
  RenderJobRequest,
  RenderProgressEvent,
} from "../../shared/renderContracts.js";
import {
  collectReferencedRelativePaths,
  validateCompositionPreflight,
} from "../validation/hostPreflightValidator.js";
import {
  RenderWorkerHost,
  type WorkerDiagnosticSignal,
  type WorkerRenderExecution,
} from "./renderWorkerHost.js";

export class RenderPreflightError extends Error {
  readonly preflight: PreflightResult;

  constructor(preflight: PreflightResult) {
    const summary = preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; ");
    super(`Composition failed Host-Side Preflight check: ${summary}`);
    this.name = "RenderPreflightError";
    this.preflight = preflight;
  }
}

export interface CoordinatedRenderOutcome {
  preflight: PreflightResult;
  execution: WorkerRenderExecution;
}

export interface CoordinatedRenderHooks {
  onProgress?: (event: RenderProgressEvent) => void;
  onPreflight?: (preflight: PreflightResult) => void;
  onDiagnostic?: (signal: WorkerDiagnosticSignal) => void;
}

/**
 * High-level Main Process coordinator coupling Host-Side Preflight validation
 * with isolated RenderWorkerHost execution.
 */
export class RenderCoordinator {
  readonly host: RenderWorkerHost;

  constructor(host?: RenderWorkerHost) {
    this.host = host ?? new RenderWorkerHost();
  }

  async render(
    request: RenderJobRequest,
    onProgressOrHooks?: ((event: RenderProgressEvent) => void) | CoordinatedRenderHooks
  ): Promise<CoordinatedRenderOutcome> {
    const hooks: CoordinatedRenderHooks =
      typeof onProgressOrHooks === "function"
        ? { onProgress: onProgressOrHooks }
        : (onProgressOrHooks ?? {});

    const entryFile = request.entryFile ?? "index.html";
    const preflight = validateCompositionPreflight(request.stageDir, {
      entryFile,
    });
    if (preflight.assetMetrics && request.initialAssetMetrics) {
      const init = request.initialAssetMetrics;
      preflight.assetMetrics.discoveredFileCount = Math.max(
        preflight.assetMetrics.discoveredFileCount,
        init.discoveredFileCount ?? 0
      );
      preflight.assetMetrics.ignoredDirectoryCount = Math.max(
        preflight.assetMetrics.ignoredDirectoryCount,
        init.ignoredDirectoryCount ?? 0
      );
      preflight.assetMetrics.ignoredFileCount = Math.max(
        preflight.assetMetrics.ignoredFileCount,
        init.ignoredFileCount ?? 0
      );
      preflight.assetMetrics.hashedFileCount = Math.max(
        preflight.assetMetrics.hashedFileCount,
        init.hashedFileCount ?? 0
      );
      preflight.assetMetrics.hashDurationMs = Math.max(
        preflight.assetMetrics.hashDurationMs,
        init.hashDurationMs ?? 0
      );
      preflight.assetMetrics.sourceDirSizeBytesEstimate =
        init.sourceDirSizeBytesEstimate ?? preflight.assetMetrics.sourceDirSizeBytesEstimate;
    }
    hooks.onPreflight?.(preflight);

    if (!preflight.ok) {
      throw new RenderPreflightError(preflight);
    }

    let stagedAssetRelPaths = request.stagedAssetRelPaths;
    if (!stagedAssetRelPaths && request.sourceMode !== "working_copy") {
      stagedAssetRelPaths = collectReferencedRelativePaths(
        preflight.stageDir,
        entryFile,
        preflight
      );
    } else if (!stagedAssetRelPaths && request.sourceMode === "working_copy" && preflight.entryPath) {
      try {
        const html = fs.readFileSync(preflight.entryPath, "utf8");
        const hasDynHint =
          /document\.createElement\s*\(/i.test(html) ||
          /\.\s*src\s*=\s*[^"'`\s;]*[+`$]/i.test(html) ||
          /\bimport\s*\(/i.test(html);
        if (!hasDynHint) {
          stagedAssetRelPaths = collectReferencedRelativePaths(
            preflight.stageDir,
            entryFile,
            preflight
          );
        }
      } catch {
        // Fallback to working_copy copy if unreadable
      }
    }

    fs.mkdirSync(path.dirname(path.resolve(request.outputPath)), { recursive: true });
    const execution = await this.host.render(
      {
        ...request,
        stageDir: preflight.stageDir,
        entryFile,
        stagedAssetRelPaths,
      },
      hooks.onProgress,
      hooks.onDiagnostic
    );

    return { preflight, execution };
  }

  cancel(jobId: string, reason?: string): boolean {
    return this.host.cancelJob(jobId, reason);
  }

  async shutdown(): Promise<void> {
    await this.host.disposeWorkerTree();
  }
}
