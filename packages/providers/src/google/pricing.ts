import type { PriceModel } from "@openfield/core";

// Paid tier, per output image. Google bills image output by token (1K at 1,120 tokens,
// and so on) and publishes the per-image equivalents used here. Every image sent in (a reference or
// an edit's base) is billed on top as input tokens, a fixed count per image whatever its size, at the
// model's input price (priced like text). Thinking tokens are billed too; they're small next to the
// image and only known after the run. There is no free tier for these models.

const PRICED = {
  currency: "USD",
  pricedAt: "2026-09-23",
  sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
};

/**
 * Input tokens for one image sent in, whatever its size (checked 2026-09-28):
 * - Nano Banana Pro: "Image input is set at 560 tokens or $0.0011 per image"
 *   (ai.google.dev/gemini-api/docs/pricing).
 * - Nano Banana 2 and 2 Lite: "charges 1120 tokens per input image"
 *   (cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing).
 */
export const INPUT_IMAGE_TOKENS = {
  "gemini-3-pro-image": 560,
  "gemini-3.1-flash-image": 1120,
  "gemini-3.1-flash-lite-image": 1120,
  // Measured: a base and its mask bill 2,240 image tokens together (2026-12-09).
  "gemini-nano-banana-3": 1120,
  "gemini-nano-banana-2.1": 1120,
} as const;

/**
 * Input price per 1M tokens at Standard: Pro $2, Nano Banana 2 $0.50, 2 Lite $0.25. Batch and Flex
 * are half and Priority 1.8x, as for output.
 */
const INPUT_PER_MTOK = {
  "gemini-3-pro-image": 2,
  "gemini-3.1-flash-image": 0.5,
  "gemini-3.1-flash-lite-image": 0.25,
  "gemini-nano-banana-3": 1.5,
  "gemini-nano-banana-2.1": 1.5,
} as const;

type Model = keyof typeof INPUT_IMAGE_TOKENS;
export const SPEED_FACTOR = { standard: 1, batch: 0.5, flex: 0.5, priority: 1.8 } as const;

/** One image sent in to `model` at `speed`. */
const input = (model: Model, speed: keyof typeof SPEED_FACTOR = "standard") => ({
  tokens: { kind: "fixed" as const, tokens: INPUT_IMAGE_TOKENS[model] },
  perMTok: INPUT_PER_MTOK[model] * SPEED_FACTOR[speed],
  // Nano Banana 3's Paint area sends the mask as a second image, and it's billed as one.
  ...(model === "gemini-nano-banana-3" && { countsMask: true }),
});

/**
 * Per 1M tokens, what Nano Banana 3 and 2.1 bill (pricing page, 2026-12-09): input $1.50, text and
 * thinking out $7.50, image out $30; Batch half. A run's cost is worked out from the tokens Google
 * reports (map-response.ts), so thinking and an SVG's text are paid for as billed.
 */
export const TOKEN_RATES: Partial<Record<string, { input: number; text: number; image: number }>> = {
  "gemini-nano-banana-3": { input: 1.5, text: 7.5, image: 30 },
  "gemini-nano-banana-2.1": { input: 1.5, text: 7.5, image: 30 },
};

/**
 * Thinking before a Nano Banana 3 or 2.1 image is drawn, billed as text out. Ranges from the live
 * runs in README.md (one or a few each): medium spent 534 to 1,099 tokens, a 4-layer split at high
 * 15,191 and an SVG at high 8,378. Minimal and high on a plain image weren't measured.
 */
const NB3_THINKING = {
  perMTok: 7.5,
  defaultLevel: "medium",
  levels: {
    minimal: { min: 0, max: 600 },
    medium: { min: 500, max: 1200 },
    high: { min: 1200, max: 8000 },
  },
  decompose: { min: 10_000, max: 20_000 },
  svg: { min: 6_000, max: 12_000 },
};

/** $30 per 1M image tokens: 1K 1,120, 2K 1,680, 4K 3,780, 8K 11,340 (pricing page). */
const NB3_TIERS = [
  { tier: "1K" as const, usd: 0.0336 },
  { tier: "2K" as const, usd: 0.0504 },
  { tier: "4K" as const, usd: 0.1134 },
  { tier: "8K" as const, usd: 0.3402 },
];
const NB3_BATCH_TIERS = NB3_TIERS.map((r) => ({ ...r, usd: r.usd / 2 }));
// Nano Banana 2.1 draws 4K in 2,520 tokens, not 3,780 (model page), and has no 8K.
const NB21_TIERS = [...NB3_TIERS.slice(0, 2), { tier: "4K" as const, usd: 0.0756 }];
const NB21_BATCH_TIERS = NB21_TIERS.map((r) => ({ ...r, usd: r.usd / 2 }));

export const PRICES = {
  "gemini-nano-banana-3": {
    kind: "per_image",
    ...PRICED,
    pricedAt: "2026-12-09",
    tiers: NB3_TIERS,
    inputImage: input("gemini-nano-banana-3"),
    thinking: NB3_THINKING,
    // Measured: a base up to 1024 × 1024 came back billed at 1K, every larger one at 2K.
    inpaint: { byPixels: [{ maxPixels: 1024 * 1024, usd: 0.0336 }, { usd: 0.0504 }] },
    // Measured: the image sent in isn't billed (1 prompt token for a 1K upscale to 2K).
    upscale: { tiers: NB3_TIERS.filter((r) => r.tier !== "1K") },
    // Measured at 1K: two images' worth of image tokens (2,240) and about 2,900 text tokens.
    svg: { images: 2, textTokens: { min: 2_000, max: 4_000 }, perMTok: 7.5 },
    // Every layer is billed as an image at the layers' tier.
    // "auto" keeps the image's size, billed by its pixels as a mask edit is (measured to 2K).
    decompose: {
      tiers: NB3_TIERS.filter((r) => r.tier !== "8K"),
      byPixels: [
        { maxPixels: 1024 * 1024, usd: 0.0336 },
        { maxPixels: 2048 * 2048, usd: 0.0504 },
        { usd: 0.1134 },
      ],
      outputs: { min: 3, max: 6 },
    },
  },
  "gemini-nano-banana-2.1": {
    kind: "per_image",
    ...PRICED,
    pricedAt: "2026-12-09",
    tiers: NB21_TIERS,
    inputImage: input("gemini-nano-banana-2.1"),
    thinking: NB3_THINKING,
  },
  // $120 per 1M output image tokens; input $2 per 1M.
  "gemini-3-pro-image": {
    kind: "per_image",
    ...PRICED,
    tiers: [
      { tier: "1K", usd: 0.134 },
      { tier: "2K", usd: 0.134 },
      { tier: "4K", usd: 0.24 },
    ],
    inputImage: input("gemini-3-pro-image"),
  },
  // $60 per 1M output image tokens (747 / 1,120 / 1,680 / 2,520 tokens); input $0.50 per 1M.
  "gemini-3.1-flash-image": {
    kind: "per_image",
    ...PRICED,
    tiers: [
      { tier: "512", usd: 0.045 },
      { tier: "1K", usd: 0.067 },
      { tier: "2K", usd: 0.101 },
      { tier: "4K", usd: 0.151 },
    ],
    inputImage: input("gemini-3.1-flash-image"),
  },
  // $30 per 1M output image tokens (1,120 tokens); input $0.25 per 1M.
  "gemini-3.1-flash-lite-image": {
    kind: "per_image",
    ...PRICED,
    tiers: [{ tier: "1K", usd: 0.0336 }],
    inputImage: input("gemini-3.1-flash-lite-image"),
  },
} satisfies Record<string, PriceModel>;

/**
 * The other speeds, from the same pricing page (updated 2026-09-22, checked 2026-09-23). Batch and
 * Flex are half of Standard. Priority is exactly 1.8x Standard, but Google publishes it only per
 * token ($216 per 1M image output tokens), so its per-image figures are derived: 1,120 and 2,000
 * tokens. Nano Banana 2 and 2 Lite offer Batch only.
 */
export const SPEED_PRICES = {
  // Batch is half on both (pricing page). Not tried live: README.md.
  "gemini-nano-banana-3": {
    batch: {
      kind: "per_image",
      ...PRICED,
      pricedAt: "2026-12-09",
      tiers: NB3_BATCH_TIERS,
      inputImage: input("gemini-nano-banana-3", "batch"),
      thinking: { ...NB3_THINKING, perMTok: NB3_THINKING.perMTok / 2 },
    },
  },
  "gemini-nano-banana-2.1": {
    batch: {
      kind: "per_image",
      ...PRICED,
      pricedAt: "2026-12-09",
      tiers: NB21_BATCH_TIERS,
      inputImage: input("gemini-nano-banana-2.1", "batch"),
      thinking: { ...NB3_THINKING, perMTok: NB3_THINKING.perMTok / 2 },
    },
  },
  "gemini-3-pro-image": {
    batch: {
      kind: "per_image",
      ...PRICED,
      tiers: [
        { tier: "1K", usd: 0.067 },
        { tier: "2K", usd: 0.067 },
        { tier: "4K", usd: 0.12 },
      ],
      inputImage: input("gemini-3-pro-image", "batch"),
    },
    flex: {
      kind: "per_image",
      ...PRICED,
      tiers: [
        { tier: "1K", usd: 0.067 },
        { tier: "2K", usd: 0.067 },
        { tier: "4K", usd: 0.12 },
      ],
      inputImage: input("gemini-3-pro-image", "flex"),
    },
    priority: {
      kind: "per_image",
      ...PRICED,
      tiers: [
        { tier: "1K", usd: 0.24192 },
        { tier: "2K", usd: 0.24192 },
        { tier: "4K", usd: 0.432 },
      ],
      inputImage: input("gemini-3-pro-image", "priority"),
    },
  },
  "gemini-3.1-flash-image": {
    batch: {
      kind: "per_image",
      ...PRICED,
      tiers: [
        { tier: "512", usd: 0.022 },
        { tier: "1K", usd: 0.034 },
        { tier: "2K", usd: 0.05 },
        { tier: "4K", usd: 0.076 },
      ],
      inputImage: input("gemini-3.1-flash-image", "batch"),
    },
  },
  "gemini-3.1-flash-lite-image": {
    batch: {
      kind: "per_image",
      ...PRICED,
      tiers: [{ tier: "1K", usd: 0.0168 }],
      inputImage: input("gemini-3.1-flash-lite-image", "batch"),
    },
  },
} satisfies Record<string, Record<string, PriceModel>>;
