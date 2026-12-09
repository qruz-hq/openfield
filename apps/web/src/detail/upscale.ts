import {
  type Asset,
  type CostEstimate,
  type ModelListItem,
  type PixelSize,
  type ResolutionTier,
  t,
  upscaleOpParamsSchema,
  upscaleSize,
  upscaleStep,
} from "@openfield/core";
import { estimate } from "@openfield/providers/manifest";
import { tightCost } from "../lib/cost";

// Upscale in the detail view (design 2qyvgfDQga, KVEjVLrYwK): which model upscales, the sizes it
// can take this image to and what each costs, and what an upscaled image's Info says about where
// it came from. Pure, so the menu, the Info tab and their tests read it the same way.

/** The long side of each tier: an image already that long has nothing to gain from it. */
const TIER_SIDE: Partial<Record<ResolutionTier, number>> = { "2K": 2048, "4K": 4096, "8K": 8192 };

/** The first model that can upscale with a key in place, or undefined: then there's no Upscale. */
export const upscaleModel = (models: readonly ModelListItem[] | undefined): ModelListItem | undefined =>
  models?.find((m) => m.ready && m.enabled && m.capabilities.ops.upscale && m.capabilities.upscale);

export interface UpscaleChoice {
  tier: ResolutionTier;
  /** About how big it comes out (the model decides exactly). */
  size: PixelSize;
  /** The tier it goes through first, when it runs in two steps. */
  via: ResolutionTier | undefined;
  estimate: CostEstimate;
  price: string | undefined;
}

/**
 * The sizes this image can be upscaled to, smallest first: none when the model won't take it (each
 * side, its pixels and its shape, as the server checks), and none it's already as large as.
 */
export function upscaleChoices(model: ModelListItem | undefined, image: PixelSize): UpscaleChoice[] {
  const rules = model?.capabilities.upscale;
  if (!model || !rules) return [];
  const short = Math.min(image.width, image.height);
  const long = Math.max(image.width, image.height);
  if (
    short < rules.minSide ||
    long > rules.maxSide ||
    image.width * image.height > rules.maxPixels ||
    long / Math.max(1, short) > rules.maxRatio
  )
    return [];
  return rules.tiers.flatMap((tier) => {
    if (long >= (TIER_SIDE[tier] ?? Number.POSITIVE_INFINITY)) return [];
    const cost = estimate(model, { op: "upscale", resolution: tier, batch: 1, inputImageSizes: [image] });
    return [
      {
        tier,
        size: upscaleSize(rules, tier, image),
        via: upscaleStep(rules, tier, image),
        estimate: cost,
        price: tightCost(cost),
      },
    ];
  });
}

/** A choice's second line: "2304 × 3072", or "7008 × 9344, in two steps". */
export const choiceSubtitle = (choice: UpscaleChoice) =>
  t(choice.via ? "upscale.sizeSteps" : "upscale.size", {
    width: String(choice.size.width),
    height: String(choice.size.height),
  });

export interface Upscaled {
  to: ResolutionTier;
  via: ResolutionTier | undefined;
  /** The note above Details: where it came from, and in how many steps. */
  note: string;
  /** "White vases, red berries · 8K". */
  title: string;
  /** "Nano Banana 3 · Upscale". */
  madeWith: string;
}

/**
 * What an upscaled image's Info shows, from its own record (opParams.upscale), or null for any
 * other image. `from` is the image it came from, titled as its own Info would title it.
 */
export function upscaledInfo(
  asset: Pick<Asset, "op" | "opParams">,
  from: { title: string } | null,
  fallbackTitle: string,
  model: string | undefined,
): Upscaled | null {
  if (asset.op !== "upscale") return null;
  const record = upscaleOpParamsSchema.safeParse(asset.opParams?.upscale).data;
  if (!record) return null;
  const name = from?.title ?? fallbackTitle;
  const size = { width: String(record.from.width), height: String(record.from.height) };
  return {
    to: record.to,
    via: record.via,
    note: record.via
      ? t("upscale.fromSteps", { name, ...size, via: record.via, to: record.to })
      : t("upscale.from", { name, ...size }),
    title: t("upscale.titled", { title: name, tier: record.to }),
    madeWith: t("upscale.madeWith", { model: model ?? "" }),
  };
}
