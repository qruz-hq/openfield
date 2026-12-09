import {
  type CostEstimate,
  type ModelListItem,
  type PixelSize,
  type ResolutionTier,
  t,
  upscaleSize,
  upscaleStep,
} from "@openfield/core";
import { formatRate } from "../../../detail/layers/stack";
import { tightCost } from "../../../lib/cost";

// The Upscale node's price box (design skTEoWuBgt, Price): one row per step the run takes, from the
// estimate's own breakdown, a total when there are two, and a note with the size it comes out at.
// Pure, so the rows and the server's estimate are tested together.

export interface UpscalePrice {
  rows: { label: string; value: string }[];
  /** "1152 × 1536 to about 7008 × 9344. 8K needs a 2K image, so this runs in two steps." */
  note: string | null;
}

export function upscalePrice(
  model: ModelListItem,
  tier: ResolutionTier,
  image: PixelSize | undefined,
  estimate: CostEstimate | null,
): UpscalePrice | null {
  const rules = model.capabilities.upscale;
  if (!rules || !estimate) return null;
  const total = tightCost(estimate);
  if (!total) return null;
  const steps = estimate.breakdown?.filter((part) => part.part === "step") ?? [];
  const rows =
    steps.length === 2
      ? [
          {
            label: t("canvas.nodes.upscale.price.first", { tier: steps[0]!.tier ?? "" }),
            value: formatRate(steps[0]!.max, estimate.currency),
          },
          {
            label: t("canvas.nodes.upscale.price.then", { tier: steps[1]!.tier ?? tier }),
            value: formatRate(steps[1]!.max, estimate.currency),
          },
          { label: t("canvas.nodes.upscale.price.total"), value: total },
        ]
      : [{ label: t("canvas.nodes.upscale.price.one", { tier }), value: total }];
  if (!image) return { rows, note: null };
  const via = upscaleStep(rules, tier, image);
  const size = upscaleSize(rules, tier, image);
  // Pixels read as they're written, 1152 × 1536, never grouped like a count.
  const values = {
    fromWidth: String(image.width),
    fromHeight: String(image.height),
    width: String(size.width),
    height: String(size.height),
    to: tier,
    via: via ?? "",
  };
  return {
    rows,
    note: t(via ? "canvas.nodes.upscale.price.noteSteps" : "canvas.nodes.upscale.price.note", values),
  };
}
