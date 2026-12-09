import {
  type CostEstimate,
  formatMoney,
  type ModelListItem,
  type PixelSize,
  type ResolutionTier,
  t,
  upscaleSize,
  upscaleStep,
} from "@openfield/core";
import { tightCost } from "../../../lib/cost";

// The Upscale node's price box (design skTEoWuBgt, Price): one row per step the run takes, from the
// estimate's own breakdown, in cents as drawn ($0.05, $0.34), a total when there are two, and a note
// with the size it comes out at. Several images: one row for them all, and each one's sizes.
// Pure, so the rows and the server's estimate are tested together.

export interface UpscalePrice {
  rows: { label: string; value: string }[];
  /** "1152 × 1536 to about 7008 × 9344. 8K needs a 2K image, so this runs in two steps." */
  note: string | null;
}

/** Several images' sizes are listed up to this many; past it, the note only says about the steps. */
const LISTED = 4;

/** Pixels read as they're written, 1152 × 1536, never grouped like a count. */
function sizeValues(rules: Rules, tier: ResolutionTier, image: PixelSize) {
  const size = upscaleSize(rules, tier, image);
  return {
    fromWidth: String(image.width),
    fromHeight: String(image.height),
    width: String(size.width),
    height: String(size.height),
  };
}

type Rules = NonNullable<ModelListItem["capabilities"]["upscale"]>;

/** `images`: each image coming in, with its size where it's known exactly. */
export function upscalePrice(
  model: ModelListItem,
  tier: ResolutionTier,
  images: readonly (PixelSize | undefined)[],
  estimate: CostEstimate | null,
): UpscalePrice | null {
  const rules = model.capabilities.upscale;
  if (!rules || !estimate) return null;
  const total = tightCost(estimate);
  if (!total) return null;
  if (images.length > 1) return manyPrice(rules, tier, images, total);
  const [image] = images;
  const steps = estimate.breakdown?.filter((part) => part.part === "step") ?? [];
  const rows =
    steps.length === 2
      ? [
          {
            label: t("canvas.nodes.upscale.price.first", { tier: steps[0]!.tier ?? "" }),
            value: formatMoney(steps[0]!.max, estimate.currency),
          },
          {
            label: t("canvas.nodes.upscale.price.then", { tier: steps[1]!.tier ?? tier }),
            value: formatMoney(steps[1]!.max, estimate.currency),
          },
          { label: t("canvas.nodes.upscale.price.total"), value: total },
        ]
      : [{ label: t("canvas.nodes.upscale.price.one", { tier }), value: total }];
  if (!image) return { rows, note: null };
  const via = upscaleStep(rules, tier, image);
  const values = { ...sizeValues(rules, tier, image), to: tier, via: via ?? "" };
  return {
    rows,
    note: t(via ? "canvas.nodes.upscale.price.noteSteps" : "canvas.nodes.upscale.price.note", values),
  };
}

/** One row for every image, priced together, then each one's sizes while they fit in a line or two. */
function manyPrice(
  rules: Rules,
  tier: ResolutionTier,
  images: readonly (PixelSize | undefined)[],
  total: string,
): UpscalePrice {
  const rows = [
    { label: t("canvas.nodes.upscale.price.many", { tier, count: images.length }), value: total },
  ];
  const known = images.filter((image): image is PixelSize => !!image);
  const vias = known.map((image) => upscaleStep(rules, tier, image)).filter(Boolean);
  const via = vias[0];
  // How many go through the smaller tier first: "the smaller one runs", or "ones run".
  const steps = { to: tier, via: via ?? "", small: vias.length };
  if (known.length === images.length && known.length <= LISTED) {
    const sizes = known
      .map((image) => t("canvas.nodes.upscale.price.size", sizeValues(rules, tier, image)))
      .join(", ");
    return {
      rows,
      note: t(via ? "canvas.nodes.upscale.price.noteManySteps" : "canvas.nodes.upscale.price.noteMany", {
        sizes,
        ...steps,
      }),
    };
  }
  return { rows, note: via ? t("canvas.nodes.upscale.price.stepsMany", steps) : null };
}
