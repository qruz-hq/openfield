import type { ResolutionTier } from "../constants";
import type { PixelSize } from "../schemas/common";
import type { Capabilities } from "../schemas/manifest";

// Upscale rules a model declares (capabilities.upscale), shared by the estimate, the adapter, the
// server and both editors so they agree on when an upscale runs in two steps and roughly how big
// it comes out. Pure and browser-safe.

type UpscaleRules = NonNullable<Capabilities["upscale"]>;

/** The tier an upscale goes through first when the image is too small for the one asked, else undefined. */
export function upscaleStep(
  rules: Pick<UpscaleRules, "steps">,
  tier: ResolutionTier,
  image: PixelSize,
): ResolutionTier | undefined {
  const step = rules.steps?.find((s) => s.tier === tier);
  if (!step) return undefined;
  const small =
    image.width * image.height < step.minPixels && Math.max(image.width, image.height) < step.minLongSide;
  return small ? step.via : undefined;
}

/** The long side each tier makes. */
export const UPSCALE_TIER_SIDE: Partial<Record<ResolutionTier, number>> = {
  "2K": 2048,
  "4K": 4096,
  "8K": 8192,
};

/** Already as long as the tier makes: upscaling it to that tier would make nothing larger. */
export function upscaleReached(tier: ResolutionTier, image: PixelSize): boolean {
  return Math.max(image.width, image.height) >= (UPSCALE_TIER_SIDE[tier] ?? Number.POSITIVE_INFINITY);
}

/** Pixels in a 1K-tier image at most: 2,048 patches of 32 px (Gemini's tier rule). */
const ONE_K_TIER_PIXELS = 2048 * 32 * 32;

/**
 * Roughly the size an upscale makes, for placeholders and the Upscale menu. From live runs and
 * the model page: 2K doubles each side, 4K quadruples a 1K-tier image and doubles a larger one,
 * and 8K fills as much of 8192 × 8192 as the shape allows, on 32 px steps. Approximate: the model
 * decides the exact size.
 */
export function upscaleSize(
  rules: Pick<UpscaleRules, "steps" | "maxPixels">,
  tier: ResolutionTier,
  image: PixelSize,
): PixelSize {
  const via = upscaleStep(rules, tier, image);
  const from = via ? upscaleSize(rules, via, image) : image;
  const scaled = (factor: number) =>
    fit({ width: from.width * factor, height: from.height * factor }, rules.maxPixels);
  switch (tier) {
    case "2K":
      return scaled(2);
    case "4K":
      return scaled(from.width * from.height <= ONE_K_TIER_PIXELS ? 4 : 2);
    case "8K":
      return fit({ width: from.width * 64, height: from.height * 64 }, rules.maxPixels);
    default:
      return from;
  }
}

/**
 * The size held to `maxPixels` in its own shape. A simple shape (3:4) keeps it exactly, in whole
 * 32 px steps of it, as the model page's tables do; any other rounds each side down to 32 px.
 */
function fit(size: PixelSize, maxPixels: number): PixelSize {
  const w = Math.round(size.width);
  const h = Math.round(size.height);
  if (w * h <= maxPixels) return { width: w, height: h };
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const g = gcd(w, h);
  const unit = { width: (w / g) * 32, height: (h / g) * 32 };
  const steps = Math.floor(Math.sqrt(maxPixels / (unit.width * unit.height)));
  if (steps >= 1) return { width: unit.width * steps, height: unit.height * steps };
  const scale = Math.sqrt(maxPixels / (w * h));
  const step = (px: number) => Math.max(32, Math.floor((px * scale) / 32) * 32);
  return { width: step(w), height: step(h) };
}
