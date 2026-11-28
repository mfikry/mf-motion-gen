import { parseFpsValue } from "../../shared/frameMath.js";
import type { FpsFraction } from "../../shared/renderContracts.js";

export function parseCompositionMetadata(html: string): {
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: FpsFraction | null;
} {
  const positiveAttr = (name: string): number | null => {
    const m = new RegExp(`data-${name}\\s*=\\s*["']?([0-9]+(?:\\.[0-9]+)?)`, "i").exec(html);
    if (!m) return null;
    const val = Number(m[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  };

  const fpsMatch = /data-fps\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  const rawFps = fpsMatch ? (fpsMatch[1] ?? fpsMatch[2] ?? fpsMatch[3] ?? "") : null;

  return {
    width: positiveAttr("width"),
    height: positiveAttr("height"),
    durationSec: positiveAttr("duration"),
    fps: parseFpsValue(rawFps),
  };
}
