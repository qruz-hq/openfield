import { z } from "zod";
import { COST_PARTS, COST_SOURCES, ESTIMATE_CONFIDENCES } from "../constants";
import { currencySchema, dateOrTimestampSchema, resolutionTierSchema, videoResolutionSchema } from "./common";

// Cost is pure data (§0.13, §6.9). Currency is a string with USD the only v1 value (§2.12).

export const perImagePriceSchema = z.strictObject({
  quality: z.string().min(1).optional(),
  tier: resolutionTierSchema.optional(),
  usd: z.number().nonnegative(),
});

const priced = {
  currency: currencySchema,
  pricedAt: dateOrTimestampSchema,
  sourceUrl: z.url(),
};

/**
 * The input tokens a company counts for one image sent in (a reference or an edit's base): the
 * same for every image, or counted in square patches of its pixels.
 */
export const inputImageTokensSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fixed"), tokens: z.int().nonnegative() }),
  z.strictObject({
    kind: z.literal("patches"),
    /** Pixels along a patch's side. */
    patch: z.int().positive(),
    /** A smaller image is scaled up until its long side reaches this, at most `maxScale` times. */
    scaleTo: z.int().positive(),
    maxScale: z.number().min(1),
    /** A patch grid wider or taller than this ratio is padded to it. */
    maxRatio: z.number().min(1),
    /** Past this many patches the image is shrunk to fit. */
    maxPatches: z.int().positive(),
    /** An image whose size isn't known yet (still to come from a node upstream). */
    unknown: z.strictObject({ min: z.int().nonnegative(), max: z.int().nonnegative() }),
  }),
]);

/**
 * What one image sent in costs on top of a per-image price: tokens counted from it, or a flat price
 * per image past the first few of each call, which are free (Seedream 5.0 Pro: the first one).
 */
export const inputImagePriceSchema = z.union([
  z.strictObject({
    tokens: inputImageTokensSchema,
    perMTok: z.number().nonnegative(),
    /** A native mask edit's mask is billed as one more image sent in (Nano Banana 3). */
    countsMask: z.boolean().optional(),
  }),
  z.strictObject({ usd: z.number().nonnegative(), freePerCall: z.int().nonnegative() }),
]);

/**
 * A per-image price by the output's pixel count, for a company that bills by pixels rather than by
 * the size it was asked for. Rows go smallest first; the first whose maxPixels covers the image
 * applies, and the last has none.
 */
export const pixelPriceSchema = z
  .array(z.strictObject({ maxPixels: z.int().positive().optional(), usd: z.number().nonnegative() }))
  .min(1)
  .refine((rows) => rows.at(-1)?.maxPixels === undefined, { message: "the last row has no maxPixels" });

/**
 * A layer separation's price (decompose): every image it makes, the base and each layer, is billed
 * at these rates. How many it makes is up to the model, between `outputs.min` and `outputs.max`.
 */
export const decomposePriceSchema = z.strictObject({
  tiers: z.array(perImagePriceSchema).min(1),
  byPixels: pixelPriceSchema.optional(),
  outputs: z.strictObject({ min: z.int().positive(), max: z.int().positive() }),
});

/** A token count that varies from run to run: the fewest and most a call is expected to use. */
export const tokenRangeSchema = z
  .strictObject({ min: z.int().nonnegative(), max: z.int().nonnegative() })
  .refine((r) => r.min <= r.max, { message: "min must not be above max" });

/**
 * Thinking a call spends before it draws, billed per token on top of the images (Gemini). By the
 * level asked for, and for the work that always thinks hard (a layer split, an SVG). Ranges, from
 * measured runs; the bill says what it really was.
 */
export const thinkingPriceSchema = z.strictObject({
  perMTok: z.number().nonnegative(),
  levels: z.record(z.string().min(1), tokenRangeSchema),
  /** The level a request that doesn't say thinks at. */
  defaultLevel: z.string().min(1),
  decompose: tokenRangeSchema.optional(),
  svg: tokenRangeSchema.optional(),
});

export const priceModelSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("per_image"),
    ...priced,
    tiers: z.array(perImagePriceSchema).min(1),
    /** Wins over `tiers` once the output's pixels are known: an exact size, or a finished image. */
    byPixels: pixelPriceSchema.optional(),
    inputImage: inputImagePriceSchema.optional(),
    decompose: decomposePriceSchema.optional(),
    thinking: thinkingPriceSchema.optional(),
    /** A native mask edit bills at the rate its base's pixels fall in, whatever tier was asked. */
    inpaint: z.strictObject({ byPixels: pixelPriceSchema }).optional(),
    /** An upscale bills its output tier at these rates, and nothing for the image sent in. */
    upscale: z.strictObject({ tiers: z.array(perImagePriceSchema).min(1) }).optional(),
    /**
     * A layered SVG (Nano Banana 3): `images` images at the tier's rate per call, plus the SVG's
     * text at perMTok.
     */
    svg: z
      .strictObject({
        images: z.int().positive(),
        textTokens: tokenRangeSchema,
        perMTok: z.number().nonnegative(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("per_token"),
    ...priced,
    textInputPerMTok: z.number().nonnegative(),
    imageInputPerMTok: z.number().nonnegative(),
    /** Input tokens one image sent in costs, at imageInputPerMTok. Absent: not priced. */
    imageInputTokens: inputImageTokensSchema.optional(),
    imageOutputPerMTok: z.number().nonnegative(),
    cachedInputPerMTok: z.number().nonnegative().optional(),
    /** Output tokens per (quality, size): the only way to estimate before a run. */
    outputTokenTable: z.array(
      z.strictObject({ quality: z.string().min(1), size: z.string().min(1), tokens: z.int().nonnegative() }),
    ),
    /**
     * Per quality, the base of OpenAI's output token calculator, so an exact pixel size the table
     * has no row for (an edit sent at its image's own size) is priced as it's sent.
     */
    outputTokenBases: z.record(z.string().min(1), z.int().positive()).optional(),
  }),
  z.strictObject({ kind: z.literal("per_second"), ...priced, perSecond: z.number().nonnegative() }),
  /**
   * A video billed on tokens the company counts from its output: width × height × fps × seconds /
   * 1024 (BytePlus Seedance). The sizes and frame rate come from the manifest's video capability,
   * so an estimate is exact once the aspect ratio is. The first rate that matches the run wins; a
   * row without a resolution or sound matches any.
   */
  z.strictObject({
    kind: z.literal("video_tokens"),
    ...priced,
    rates: z
      .array(
        z.strictObject({
          resolution: videoResolutionSchema.optional(),
          audio: z.boolean().optional(),
          perMTok: z.number().nonnegative(),
        }),
      )
      .min(1),
  }),
  z.strictObject({ kind: z.literal("provider_estimate"), ...priced }),
  z.strictObject({ kind: z.literal("unknown") }),
]);

export const costEstimateSchema = z.object({
  currency: currencySchema,
  min: z.number().nonnegative(),
  /** Equals min when exact. */
  max: z.number().nonnegative(),
  confidence: z.enum(ESTIMATE_CONFIDENCES),
  /** Human string for the tooltip, e.g. "3 images × $0.134 (2K)". */
  basis: z.string(),
  /** Empty when the price is unknown. */
  pricedAt: z.string(),
  /**
   * What the total is made of, for a panel that lists it: the images made (`count` of them), the
   * images sent in, thinking, an SVG's text, or each step of a run made in steps (its `tier`).
   * Absent: the basis says it all.
   */
  breakdown: z
    .array(
      z.object({
        part: z.enum(COST_PARTS),
        min: z.number().nonnegative(),
        max: z.number().nonnegative(),
        count: z.int().positive().optional(),
        tier: resolutionTierSchema.optional(),
      }),
    )
    .optional(),
});

export const costActualSchema = z.object({
  currency: currencySchema,
  amount: z.number().nonnegative(),
  confidence: z.enum(COST_SOURCES),
  basis: z.string(),
});

/** usage_log.units */
export const usageUnitsSchema = z.object({
  images: z.int().nonnegative().optional(),
  tokensIn: z.int().nonnegative().optional(),
  tokensOut: z.int().nonnegative().optional(),
  cachedIn: z.int().nonnegative().optional(),
  /** Seconds of video billed. */
  seconds: z.number().nonnegative().optional(),
});

/**
 * Output tokens for one image of exactly this size, by OpenAI's calculator in its image generation
 * guide, from a quality's base (`outputTokenBases`): the long side gets the base and the short side
 * gets it scaled by the shape (rounded half to even), and the product scales with the pixel count.
 */
export function outputTokensFor(base: number, width: number, height: number): number {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const s = base / (long / short);
  const floor = Math.floor(s);
  const scaled = s - floor === 0.5 ? floor + (floor % 2) : Math.round(s);
  return Math.ceil((base * scaled * (2e6 + width * height)) / 4e6);
}

export type PerImagePrice = z.infer<typeof perImagePriceSchema>;
export type PriceModel = z.infer<typeof priceModelSchema>;
export type InputImageTokens = z.infer<typeof inputImageTokensSchema>;
export type InputImagePrice = z.infer<typeof inputImagePriceSchema>;
export type PixelPrice = z.infer<typeof pixelPriceSchema>;
export type DecomposePrice = z.infer<typeof decomposePriceSchema>;
export type TokenRange = z.infer<typeof tokenRangeSchema>;
export type ThinkingPrice = z.infer<typeof thinkingPriceSchema>;

/** The usd of the first row of a pixel price that covers an image this many pixels. */
export function pixelPriceFor(rows: PixelPrice, pixels: number): number {
  return (rows.find((r) => r.maxPixels === undefined || pixels <= r.maxPixels) ?? rows.at(-1)!).usd;
}
export type CostEstimate = z.infer<typeof costEstimateSchema>;
export type CostActual = z.infer<typeof costActualSchema>;
export type UsageUnits = z.infer<typeof usageUnitsSchema>;
