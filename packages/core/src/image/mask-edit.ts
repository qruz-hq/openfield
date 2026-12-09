import { t } from "../i18n";
import type { PixelSize } from "../schemas/common";
import type { Capabilities } from "../schemas/manifest";

// A native mask edit's base checked against the model's own rules (capabilities.maskEdit), shared
// by the server, which refuses the run before anything is spent, and the Edit tab, which says so
// before Generate. Pure and browser-safe: whether the image has see-through pixels is the caller's
// to find out.

type MaskEditRules = NonNullable<Capabilities["maskEdit"]>;

export type MaskEditProblem = "tooBig" | "tooSmall" | "shape" | "transparent";

/**
 * Why the model can't change painted areas on this image, or null when it can. `transparent`:
 * whether the image has see-through pixels, when known.
 */
export function maskEditProblem(
  rules: MaskEditRules,
  image: PixelSize,
  transparent = false,
): MaskEditProblem | null {
  const { width, height } = image;
  if (width * height > rules.maxPixels) return "tooBig";
  if (Math.min(width, height) < rules.minSide) return "tooSmall";
  if (Math.max(width, height) / Math.max(1, Math.min(width, height)) > rules.maxRatio) return "shape";
  if (rules.opaque && transparent) return "transparent";
  return null;
}

/** The words for a problem, the model named, as the server's refusal and the Edit tab say them. */
export function maskEditProblemText(
  problem: MaskEditProblem,
  rules: MaskEditRules,
  model: string,
  image: PixelSize,
): string {
  // Sizes as written on the design ("4096 × 5464"), not grouped like counts.
  const size = { width: String(image.width), height: String(image.height) };
  switch (problem) {
    case "tooBig": {
      // The largest square it takes: about 4 megapixels is 2048 × 2048.
      const side = String(Math.floor(Math.sqrt(rules.maxPixels)));
      return t("errors.maskEditTooBig", { model, maxWidth: side, maxHeight: side, ...size });
    }
    case "tooSmall":
      return t("errors.maskEditTooSmall", { model, min: String(rules.minSide), ...size });
    case "shape":
      return t("errors.maskEditShape", { model, ratio: rules.maxRatio });
    case "transparent":
      return t("errors.maskEditTransparent", { model });
  }
}
