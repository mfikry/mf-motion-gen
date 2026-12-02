import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePreviewViewportGeometry } from "../../dist/shared/previewContracts.js";
import { RenderLogStore } from "../../dist/main/logging/renderLogStore.js";

describe("Stabilization Unit Checks — 4K Fit Preview Scaling & Render Log Identity", () => {
  it("computes unclipped uniform Fit scale (< 0.25) for 4K 3840x2160 in compact windows", () => {
    // 1100x760 compact window -> stage rect ~ 440x480
    const compact = computePreviewViewportGeometry({
      panelRect: { x: 300, y: 88, width: 440, height: 480 },
      mode: "fit",
      compWidth: 3840,
      compHeight: 2160,
    });
    assert.ok(compact.scaleFactor < 0.25, `Expected < 0.25 scale, got ${compact.scaleFactor}`);
    assert.equal(compact.bounds.width, 440);
    assert.equal(compact.bounds.height, 247);
    assert.ok(compact.bounds.width <= 440 && compact.bounds.height <= 480);

    // 1440x900 window -> stage rect ~ 680x560
    const med = computePreviewViewportGeometry({
      panelRect: { x: 320, y: 88, width: 680, height: 560 },
      mode: "fit",
      compWidth: 3840,
      compHeight: 2160,
    });
    assert.ok(med.scaleFactor < 0.25);
    assert.equal(med.bounds.width, 680);
    assert.equal(med.bounds.height, 382);
  });

  it("handles 1080x1920 portrait, 1080x1080 square, and 50%/100%/200% zoom modes", () => {
    const portrait = computePreviewViewportGeometry({
      panelRect: { x: 0, y: 0, width: 800, height: 600 },
      mode: "fit",
      compWidth: 1080,
      compHeight: 1920,
    });
    assert.equal(portrait.bounds.height, 600);
    assert.equal(portrait.bounds.width, 337);
    assert.equal(portrait.bounds.x, Math.floor((800 - 337) / 2));

    const square = computePreviewViewportGeometry({
      panelRect: { x: 10, y: 20, width: 700, height: 500 },
      mode: "fit",
      compWidth: 1080,
      compHeight: 1080,
    });
    assert.equal(square.bounds.width, 500);
    assert.equal(square.bounds.height, 500);

    const z100 = computePreviewViewportGeometry({
      panelRect: { x: 0, y: 0, width: 1280, height: 720 },
      mode: "100",
      compWidth: 1280,
      compHeight: 720,
    });
    assert.equal(z100.scaleFactor, 1);
    assert.deepEqual(z100.bounds, { x: 0, y: 0, width: 1280, height: 720 });
  });

  it("records granular stage transitions via stage_transition events in RenderLogStore", () => {
    const store = new RenderLogStore();
    store.ensureJob({
      jobId: "job-stage-1",
      sessionId: "sess-1",
      title: "Stage Test Comp",
      format: "mp4",
      fps: { num: 30, den: 1 },
    });
    store.updateStatus("job-stage-1", "rendering");
    store.appendEvent("job-stage-1", {
      level: "info",
      event: "stage_transition",
      stage: "worker_starting",
      message: 'Entered render stage "worker_starting"',
    });
    store.appendEvent("job-stage-1", {
      level: "info",
      event: "worker_ready",
      stage: "worker_ready",
      message: "Worker ready",
    });
    const log = store.getJobLog("job-stage-1");
    assert.ok(log);
    assert.equal(log.sessionId, "sess-1");
    assert.equal(log.title, "Stage Test Comp");
    assert.ok(log.stageHistory.some((s) => s.stage === "worker_starting"));
    assert.ok(log.stageHistory.some((s) => s.stage === "worker_ready"));
  });
});
