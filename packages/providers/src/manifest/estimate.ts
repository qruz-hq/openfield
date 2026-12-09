import {
  type CostEstimate,
  DEFAULT_CURRENCY,
  formatMoney,
  type InputImageTokens,
  type ModelManifest,
  type NormalizedRequest,
  outputTokensFor,
  type PerImagePrice,
  type PriceModel,
  pixelPriceFor,
  type ResolutionTier,
  type SpeedId,
  type TokenRange,
  t,
  upscaleStep,
} from "@openfield/core";
import { inOneCall, isGroupRun } from "./batch";
import { layerCountCountsBase, mostLayers } from "./layers";
import { editSizeFor } from "./size";
import { pricedOp, priceFor, resolveSpeed, speedOffer } from "./speed";
import { resolveVideo, videoRate, videoSize, videoSizes, videoTokens } from "./video";

// §0.13: pure. Reads the manifest's prices and the request, never credentials, the network or the
// clock, so the composer can re-run it on every chip change.

/**
 * The fields a price depends on. A full NormalizedRequest fits, and so does the composer's state.
 * `speed` is what the company's settings resolve to; a speed the model lacks prices as Standard.
 * `inputImages` counts the images sent in (references and an edit's base) where the request itself
 * doesn't carry them, as on a canvas before upstream images exist. `inputImageSizes` are the pixel
 * sizes of those known so far, in order; the rest are priced as any size could be.
 */
export type EstimateRequest = Pick<NormalizedRequest, "batch"> &
  Partial<
    Pick<
      NormalizedRequest,
      | "resolution"
      | "quality"
      | "size"
      | "prompt"
      | "promptAfterPreset"
      | "op"
      | "references"
      | "base"
      | "video"
      | "layers"
      | "providerOptions"
      | "mask"
      | "marks"
      | "background"
    >
  > & {
    speed?: SpeedId;
    inputImages?: number;
    inputImageSizes?: readonly { width: number; height: number }[];
  };

/** Images the request sends in: its references and its edit base, unless counted for it. */
export const inputImagesOf = (req: EstimateRequest): number =>
  Math.max(
    req.inputImages ?? (req.references?.length ?? 0) + (req.base ? 1 : 0),
    req.inputImageSizes?.length ?? 0,
  );

/**
 * The input tokens one image sent in is counted at: a fixed number, or its patches, worked out from
 * its size. Without a size, the range any size could come to.
 */
export function inputImageTokens(
  rule: InputImageTokens,
  size?: { width: number; height: number },
): { min: number; max: number } {
  if (rule.kind === "fixed") return { min: rule.tokens, max: rule.tokens };
  if (!size) return rule.unknown;
  const n = patchesOf(rule, size.width, size.height);
  return { min: n, max: n };
}

type PatchRule = Extract<InputImageTokens, { kind: "patches" }>;

function patchesOf(rule: PatchRule, width: number, height: number): number {
  // Whole patches along a side; the tolerance keeps a side that shrank to exactly N patches at N.
  const along = (px: number) => Math.ceil(px / rule.patch - 1e-9);
  // A small image is scaled up first, at most maxScale times.
  const scale = Math.min(rule.maxScale, Math.max(1, rule.scaleTo / Math.max(width, height)));
  let w = Math.floor(width * scale);
  let h = Math.floor(height * scale);
  // One wider or taller than maxRatio is padded out to it.
  if (w > h * rule.maxRatio) h = w / rule.maxRatio;
  else if (h > w * rule.maxRatio) w = h / rule.maxRatio;
  const patches = along(w) * along(h);
  if (patches <= rule.maxPatches) return patches;
  // Too many: shrunk to fit, then a little more so both sides end on whole patches.
  let r = Math.sqrt((rule.patch * rule.patch * rule.maxPatches) / (w * h));
  r *= Math.min(
    Math.floor((w * r) / rule.patch) / ((w * r) / rule.patch),
    Math.floor((h * r) / rule.patch) / ((h * r) / rule.patch),
  );
  return Math.min(rule.maxPatches, along(w * r) * along(h * r));
}

const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

function unknownCost(pricedAt = ""): CostEstimate {
  return {
    currency: DEFAULT_CURRENCY,
    min: 0,
    max: 0,
    confidence: "unknown",
    basis: t("cost.unknown"),
    pricedAt,
  };
}

export function estimate(manifest: ModelManifest, req: EstimateRequest): CostEstimate {
  const { speed } = resolveSpeed(manifest, req.speed ?? "standard", pricedOp(req.op));
  const price = priceFor(manifest, speed);
  const count = Math.max(1, req.batch);
  // The basis names the speed whenever it isn't Standard: "2 × $0.067 (1K, Batch)".
  const speedLabel =
    speed === "standard" ? undefined : (speedOffer(manifest, speed)?.label ?? t(`speed.names.${speed}`));
  switch (price.kind) {
    case "per_image":
      if (req.op === "upscale" && price.upscale) return upscaleCost(manifest, price, req, speedLabel);
      if (req.op === "decompose" && price.decompose)
        return withThinking(
          price,
          req,
          1,
          withInputs(manifest, price, req, 1, layersCost(manifest, price, req, speedLabel)),
        );
      if (price.inpaint && takesMask(manifest, req))
        return withThinking(price, req, count, maskEditCost(manifest, price, req, count, speedLabel));
      return withThinking(
        price,
        req,
        count,
        withInputs(
          manifest,
          price,
          req,
          count,
          imagesRow(
            price,
            perImage(manifest, price, req, count, speedLabel),
            count,
            req.resolution ?? manifest.capabilities.resolution?.default,
          ),
        ),
      );
    case "per_token": {
      const output = perToken(manifest, price, req, count, speedLabel);
      return output.confidence === "unknown" ? output : withInputs(manifest, price, req, count, output);
    }
    case "video_tokens":
      return perVideo(manifest, price, req, count, speedLabel);
    case "per_second":
    case "provider_estimate":
      // Nothing uses per_second yet, and a remote estimate needs estimateRemote().
      return unknownCost(price.pricedAt);
    case "unknown":
      return unknownCost();
  }
}

type PerImagePriceModel = Extract<PriceModel, { kind: "per_image" }>;
type PerTokenPriceModel = Extract<PriceModel, { kind: "per_token" }>;

/**
 * What the images sent in add to one call, as a range, or null when there are none or the price
 * doesn't say what they cost.
 */
function inputImageUsd(
  price: PerImagePriceModel | PerTokenPriceModel,
  req: EstimateRequest,
): { count: number; min: number; max: number } | null {
  const count = inputImagesOf(req);
  if (!count) return null;
  const rate =
    price.kind === "per_image"
      ? price.inputImage
      : price.imageInputTokens && { tokens: price.imageInputTokens, perMTok: price.imageInputPerMTok };
  if (!rate) return null;
  if ("usd" in rate) {
    const usd = Math.max(0, count - rate.freePerCall) * rate.usd;
    return { count, min: usd, max: usd };
  }
  let min = 0;
  let max = 0;
  for (let i = 0; i < count; i++) {
    const tokens = inputImageTokens(rate.tokens, req.inputImageSizes?.[i]);
    min += tokens.min;
    max += tokens.max;
  }
  return { count, min: (min * rate.perMTok) / 1e6, max: (max * rate.perMTok) / 1e6 };
}

/**
 * Adds the images sent in to an estimate: their cost, and "+ 4 reference images ($0.002)" in the
 * basis, or "+ the image you're editing" for an edit's base. They're billed per call: a model that
 * makes a batch in one call reads them once, one that doesn't reads them again for every image.
 */
function withInputs(
  manifest: ModelManifest,
  price: PerImagePriceModel | PerTokenPriceModel,
  req: EstimateRequest,
  count: number,
  cost: CostEstimate,
): CostEstimate {
  const inputs = inputImageUsd(price, req);
  if (!inputs) return cost;
  const calls = inOneCall(manifest, req) ? 1 : count;
  const low = inputs.min * calls;
  const high = inputs.max * calls;
  return {
    ...cost,
    ...(cost.breakdown && {
      breakdown: [
        ...cost.breakdown,
        { part: "inputs" as const, min: round(low), max: round(high), count: inputs.count },
      ],
    }),
    min: round(cost.min + low),
    max: round(cost.max + high),
    // Counted tokens are the company's rule for the image, not a bill: never exact.
    confidence: cost.confidence === "exact" ? "estimated" : cost.confidence,
    basis: req.base
      ? t("cost.withBase", {
          basis: cost.basis,
          references: inputs.count - 1,
          cost: moneyRange(low, high, price.currency),
        })
      : t("cost.withInputs", {
          basis: cost.basis,
          count: inputs.count,
          cost: moneyRange(low, high, price.currency),
        }),
  };
}

function perImage(
  manifest: ModelManifest,
  price: PerImagePriceModel,
  req: EstimateRequest,
  count: number,
  speedLabel: string | undefined,
): CostEstimate {
  const caps = manifest.capabilities;
  const tier = req.resolution ?? caps.resolution?.default;
  const quality = req.quality ?? caps.quality?.default;
  // A related set bills only the images the model makes, which can be as few as one.
  const fewest = isGroupRun(manifest, req) ? 1 : count;

  // An exact size bills by its own pixels where the company prices that way.
  if (price.byPixels && req.size && "width" in req.size) {
    const usd = pixelPriceFor(price.byPixels, req.size.width * req.size.height);
    const detail = [`${req.size.width}×${req.size.height}`, speedLabel].filter(Boolean).join(", ");
    return perImageCost(price, usd, count, fewest, detail);
  }

  const specificity = (p: PerImagePrice) => (p.tier ? 1 : 0) + (p.quality ? 1 : 0);
  const hit = price.tiers
    .filter((p) => (!p.tier || p.tier === tier) && (!p.quality || p.quality === quality))
    .sort((a, b) => specificity(b) - specificity(a))[0];

  if (hit) {
    const label = [hit.quality && qualityLabel(manifest, hit.quality), hit.tier, speedLabel]
      .filter(Boolean)
      .join(", ");
    return perImageCost(price, hit.usd, count, fewest, label);
  }

  // No row for this combination: show the whole range rather than guess one row.
  const amounts = price.tiers.map((p) => p.usd);
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  return {
    currency: price.currency,
    min: round(low * count),
    max: round(high * count),
    confidence: "estimated",
    basis: basis(count, moneyRange(low, high, price.currency), speedLabel),
    pricedAt: price.pricedAt,
  };
}

/** `count` images at one price, or for a related set anywhere from `fewest` up to `count` of them. */
function perImageCost(
  price: PerImagePriceModel,
  usd: number,
  count: number,
  fewest: number,
  detail: string,
): CostEstimate {
  const each = formatMoney(usd, price.currency, true);
  const plain = detail ? t("cost.basisWith", { count, each, detail }) : t("cost.basis", { count, each });
  return {
    currency: price.currency,
    min: round(usd * fewest),
    max: round(usd * count),
    confidence: fewest === count ? "exact" : "estimated",
    basis: fewest === count ? plain : t("cost.groupSet", { count, each }),
    pricedAt: price.pricedAt,
  };
}

/**
 * A layer separation: the base and each layer are billed as images, and the model
 * decides how many layers there are, so the range runs from a base and one layer to the most it
 * makes, or the most the person asked for. "auto" keeps the image's own size, so it could land at
 * any of the rates.
 */
function layersCost(
  manifest: ModelManifest,
  price: PerImagePriceModel,
  req: EstimateRequest,
  speedLabel: string | undefined,
): CostEstimate {
  const decompose = price.decompose!;
  const size = req.layers?.size;
  // "auto" keeps the image's own size, so once that's known it bills at that size's own rate.
  const source = req.inputImageSizes?.[0];
  const rows = decompose.tiers.filter(
    (p) => !p.tier || size === undefined || size === "auto" || p.tier === size,
  );
  const amounts =
    decompose.byPixels && source && (size === undefined || size === "auto")
      ? [pixelPriceFor(decompose.byPixels, source.width * source.height)]
      : (rows.length ? rows : decompose.tiers).map((p) => p.usd);
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const each = [moneyRange(low, high, price.currency), speedLabel].filter(Boolean).join(", ");
  const { min, max } = layerOutputs(manifest, price, req);
  const cost: CostEstimate = {
    currency: price.currency,
    min: round(low * min),
    max: round(high * max),
    confidence: "estimated",
    basis: layerCountCountsBase(manifest.capabilities.layers)
      ? t("cost.layersCounted", { min, max, each })
      : t("cost.layers", { max: max - 1, each }),
    pricedAt: price.pricedAt,
  };
  return keepsBreakdown(price)
    ? { ...cost, breakdown: [{ part: "images", min: cost.min, max: cost.max, count: max }] }
    : cost;
}

/** How many images a split can bill, base included: from a base and one layer to the most asked for. */
export function layerOutputs(
  manifest: ModelManifest,
  price: PerImagePriceModel,
  req: Pick<EstimateRequest, "layers">,
): { min: number; max: number } {
  const { outputs } = price.decompose!;
  const rules = manifest.capabilities.layers;
  const most = mostLayers(rules, req.layers?.maxLayers);
  if (layerCountCountsBase(rules) && most !== undefined) {
    // The count asked for includes the base, and the model may make one more or one fewer.
    return { min: Math.max(2, most - 1), max: most + 1 };
  }
  const max = most === undefined ? outputs.max : Math.min(outputs.max, Math.max(outputs.min, most + 1));
  return { min: Math.min(outputs.min, max), max };
}

/** A breakdown row added to an estimate that keeps one (priced with thinking, steps or an SVG). */
function withPart(
  cost: CostEstimate,
  row: NonNullable<CostEstimate["breakdown"]>[number],
  basis?: string,
): CostEstimate {
  return {
    ...cost,
    min: round(cost.min + row.min),
    max: round(cost.max + row.max),
    confidence: cost.confidence === "exact" ? "estimated" : cost.confidence,
    ...(basis && { basis }),
    breakdown: [...(cost.breakdown ?? []), { ...row, min: round(row.min), max: round(row.max) }],
  };
}

/** Whether a price lists what a run is made of: the models billed by token rates do (Gemini 3 and 2.1). */
const keepsBreakdown = (price: PerImagePriceModel) => Boolean(price.thinking);

/** The images row of an estimate that keeps a breakdown, from its own totals. */
function imagesRow(
  price: PerImagePriceModel,
  cost: CostEstimate,
  count: number,
  tier?: ResolutionTier,
): CostEstimate {
  if (!keepsBreakdown(price)) return cost;
  return {
    ...cost,
    breakdown: [{ part: "images", min: cost.min, max: cost.max, count, ...(tier && { tier }) }],
  };
}

/**
 * Whether an edit goes to the model with its mask (a native mask edit): an inpaint, or an edit
 * with a mask on a model that takes one, unless marks steer it (Sketch & point).
 */
const takesMask = (manifest: ModelManifest, req: EstimateRequest) =>
  manifest.capabilities.ops.inpaint &&
  !req.marks?.length &&
  (req.op === "inpaint" || (req.op === "edit" && Boolean(req.mask)));

/** Whether the request asks for a layered SVG beside the image (Nano Banana 3's File type). */
const wantsSvg = (price: PerImagePriceModel, req: EstimateRequest) =>
  Boolean(price.svg) && req.providerOptions?.fileType === "svg";

/**
 * Thinking a run spends before it draws, billed per call as text out. The level asked for, else the
 * model's default; a layer split and an SVG always think hard, at their own measured ranges.
 */
function withThinking(
  price: PerImagePriceModel,
  req: EstimateRequest,
  calls: number,
  cost: CostEstimate,
): CostEstimate {
  const thinking = price.thinking;
  if (!thinking || cost.confidence === "unknown") return cost;
  const svg = wantsSvg(price, req);
  const asked = req.providerOptions?.thinking;
  const range: TokenRange | undefined =
    req.op === "decompose"
      ? thinking.decompose
      : svg
        ? thinking.svg
        : thinking.levels[
            typeof asked === "string" && thinking.levels[asked] ? asked : thinking.defaultLevel
          ];
  let out = cost;
  if (svg && price.svg) {
    // The PNG preview is billed as a second image, and the SVG itself as text.
    const each = cost.breakdown?.find((r) => r.part === "images");
    const extra = each ? (each.max / (each.count ?? 1)) * (price.svg.images - 1) * calls : 0;
    const text = {
      min: (price.svg.textTokens.min * price.svg.perMTok * calls) / 1e6,
      max: (price.svg.textTokens.max * price.svg.perMTok * calls) / 1e6,
    };
    const basis = t("cost.withSvg", {
      basis: out.basis,
      preview: moneyRange(extra, extra, price.currency),
      text: moneyRange(text.min, text.max, price.currency),
    });
    out = withPart(out, { part: "images", min: extra, max: extra, count: calls });
    out = withPart(out, { part: "text", ...text }, basis);
  }
  if (!range) return out;
  const min = (range.min * thinking.perMTok * calls) / 1e6;
  const max = (range.max * thinking.perMTok * calls) / 1e6;
  return withPart(
    out,
    { part: "thinking", min, max },
    t("cost.withThinking", { basis: out.basis, cost: moneyRange(min, max, price.currency) }),
  );
}

/**
 * A native mask edit: billed at the rate its base's pixels fall in (measured: up to 1024 × 1024 at
 * 1K, larger at 2K), whatever tier was asked, with its mask sent as one more image. Without the
 * base's size, either rate.
 */
function maskEditCost(
  manifest: ModelManifest,
  price: PerImagePriceModel,
  req: EstimateRequest,
  count: number,
  speedLabel: string | undefined,
): CostEstimate {
  const rows = price.inpaint!.byPixels;
  const base = req.inputImageSizes?.[0];
  const amounts = base ? [pixelPriceFor(rows, base.width * base.height)] : rows.map((r) => r.usd);
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const tier = base ? (low === rows[0]!.usd ? "1K" : "2K") : undefined;
  const each = moneyRange(low, high, price.currency);
  const detail = [tier, speedLabel].filter(Boolean).join(", ");
  const images: CostEstimate = imagesRow(
    price,
    {
      currency: price.currency,
      min: round(low * count),
      max: round(high * count),
      confidence: base ? "exact" : "estimated",
      basis: detail ? t("cost.basisWith", { count, each, detail }) : t("cost.basis", { count, each }),
      pricedAt: price.pricedAt,
    },
    count,
    tier,
  );
  const withBase = withInputs(manifest, price, req, count, images);
  const rate = price.inputImage;
  if (!rate || "usd" in rate || !rate.countsMask) return withBase;
  // The mask, sent as one more image at the base's size.
  const tokens = inputImageTokens(rate.tokens, base);
  const calls = inOneCall(manifest, req) ? 1 : count;
  const min = (tokens.min * rate.perMTok * calls) / 1e6;
  const max = (tokens.max * rate.perMTok * calls) / 1e6;
  return withPart(
    withBase,
    { part: "inputs", min, max, count: 1 },
    t("cost.withMask", { basis: withBase.basis, cost: moneyRange(min, max, price.currency) }),
  );
}

/**
 * An upscale: its tier's rate, and nothing for the image sent in (measured). One the image is too
 * small for goes via another tier first, and both steps are billed; without the image's size, the
 * range runs from one step to two.
 */
function upscaleCost(
  manifest: ModelManifest,
  price: PerImagePriceModel,
  req: EstimateRequest,
  speedLabel: string | undefined,
): CostEstimate {
  const rules = manifest.capabilities.upscale;
  const tiers = price.upscale!.tiers;
  const tier = (req.resolution ?? rules?.default) as ResolutionTier | undefined;
  const usdOf = (at: ResolutionTier | undefined) => tiers.find((r) => r.tier === at)?.usd;
  const target = usdOf(tier);
  if (!rules || !tier || target === undefined) return unknownCost(price.pricedAt);
  const source = req.inputImageSizes?.[0];
  const step = rules.steps?.find((s) => s.tier === tier);
  const via = source ? upscaleStep(rules, tier, source) : step?.via;
  const viaUsd = via ? (usdOf(via) ?? 0) : 0;
  // Unknown size: two steps at most, one at least.
  const min = source || !step ? target + viaUsd : target;
  const max = target + viaUsd;
  const detail = [tier, speedLabel].filter(Boolean).join(", ");
  const steps: NonNullable<CostEstimate["breakdown"]> = [
    ...(via ? [{ part: "step" as const, tier: via, min: source || !step ? viaUsd : 0, max: viaUsd }] : []),
    { part: "step", tier, min: target, max: target },
  ];
  const each = formatMoney(target, price.currency, true);
  const basis = via
    ? [
        t("cost.basisWith", { count: 1, each: formatMoney(viaUsd, price.currency, true), detail: via }),
        t("cost.basisWith", { count: 1, each, detail }),
      ].join(" + ")
    : t("cost.basisWith", { count: 1, each, detail });
  return {
    currency: price.currency,
    min: round(min),
    max: round(max),
    confidence: min === max ? "exact" : "estimated",
    basis,
    pricedAt: price.pricedAt,
    breakdown: steps,
  };
}

function perToken(
  manifest: ModelManifest,
  price: PerTokenPriceModel,
  req: EstimateRequest,
  count: number,
  speedLabel: string | undefined,
): CostEstimate {
  const caps = manifest.capabilities;
  const quality = req.quality ?? caps.quality?.default;
  const tier = req.resolution ?? caps.resolution?.default;
  const sizeKey = req.size && "width" in req.size ? `${req.size.width}x${req.size.height}` : undefined;

  // An aspect-mode request looks up "3:4@1K" when the table is keyed by shape and tier. With no
  // size given, the model's default shape, as with the tier and quality.
  const aspect = req.size
    ? "aspect" in req.size
      ? req.size.aspect
      : undefined
    : caps.size.mode === "aspect"
      ? caps.size.default
      : undefined;
  const shapeKey = aspect && aspect !== "auto" && tier ? `${aspect}@${tier}` : undefined;

  // A quality with no rows ("auto") could be any of them.
  const rows = price.outputTokenTable.filter((r) => !quality || r.quality === quality);
  const pool = rows.length ? rows : price.outputTokenTable;
  const bySize = (key: string | undefined) => (key ? pool.filter((r) => r.size === key) : []);
  const matched = [sizeKey, shapeKey, tier].map(bySize).find((m) => m.length) ?? [];
  // An "auto" size still has a tier: its shapes give the range.
  const inTier = !matched.length && tier ? pool.filter((r) => r.size.endsWith(`@${tier}`)) : [];
  const candidates = matched.length ? matched : inTier.length ? inTier : pool;
  // An exact size the table has no row for is counted as the company counts it, never as its tier.
  const exact =
    req.size && "width" in req.size && !bySize(sizeKey).length
      ? pixelTokens(price, quality, req.size.width, req.size.height)
      : undefined;
  if (!exact && !candidates.length) return unknownCost(price.pricedAt);

  const tokens = exact ?? candidates.map((r) => r.tokens);
  const outLow = (Math.min(...tokens) * price.imageOutputPerMTok) / 1e6;
  const outHigh = (Math.max(...tokens) * price.imageOutputPerMTok) / 1e6;
  // Roughly four characters per token; input text is a small share of the total.
  const text = req.promptAfterPreset ?? req.prompt ?? "";
  const textIn = (Math.ceil(text.length / 4) * price.textInputPerMTok) / 1e6;

  const low = outLow + textIn;
  const high = outHigh + textIn;
  return {
    currency: price.currency,
    min: round(low * count),
    max: round(high * count),
    confidence: "estimated",
    basis: basis(count, moneyRange(low, high, price.currency), speedLabel),
    pricedAt: price.pricedAt,
  };
}

/** The tokens an exact size could come to: at the quality asked, else at any quality. */
function pixelTokens(
  price: PerTokenPriceModel,
  quality: string | undefined,
  width: number,
  height: number,
): number[] | undefined {
  const bases = price.outputTokenBases;
  if (!bases) return undefined;
  const asked = quality === undefined ? undefined : bases[quality];
  const counted = asked !== undefined ? [asked] : Object.values(bases);
  return counted.length ? counted.map((base) => outputTokensFor(base, width, height)) : undefined;
}

type VideoTokenPriceModel = Extract<PriceModel, { kind: "video_tokens" }>;

/**
 * A video priced on the tokens its output counts to (§0.13): exact pixels from the model's size
 * table, times its frame rate and seconds. "auto" could be any shape at that resolution, so it's
 * the range over them. Never exact: the company bills the tokens it reports afterwards.
 */
function perVideo(
  manifest: ModelManifest,
  price: VideoTokenPriceModel,
  req: EstimateRequest,
  count: number,
  speedLabel: string | undefined,
): CostEstimate {
  const caps = manifest.capabilities.video;
  if (!caps) return unknownCost(price.pricedAt);
  const size = manifest.capabilities.size;
  const asked =
    req.size && "aspect" in req.size
      ? req.size.aspect
      : req.size && "width" in req.size
        ? undefined
        : size.mode === "aspect"
          ? size.default
          : undefined;
  const { video, aspect } = resolveVideo(manifest, req.video, asked ?? "auto");
  const rate = videoRate(price, video.resolution, video.audio);
  if (rate === undefined) return unknownCost(price.pricedAt);

  const exact = aspect === "auto" ? undefined : videoSize(caps, video.resolution, aspect);
  const pixels =
    req.size && "width" in req.size ? [req.size] : exact ? [exact] : videoSizes(caps, video.resolution);
  if (!pixels.length) return unknownCost(price.pricedAt);
  const costs = pixels.map((p) => (videoTokens(p, caps.fps, video.seconds) * rate) / 1e6);
  const low = Math.min(...costs);
  const high = Math.max(...costs);
  const detail =
    pixels.length === 1
      ? t("cost.video", { seconds: video.seconds, size: `${pixels[0]!.width}×${pixels[0]!.height}` })
      : t("cost.videoAnyShape", { seconds: video.seconds, resolution: video.resolution });
  return {
    currency: price.currency,
    min: round(low * count),
    max: round(high * count),
    confidence: "estimated",
    basis: basis(
      count,
      moneyRange(low, high, price.currency),
      speedLabel ? `${detail}, ${speedLabel}` : detail,
    ),
    pricedAt: price.pricedAt,
  };
}

function basis(count: number, each: string, detail: string | undefined): string {
  return detail ? t("cost.basisWith", { count, each, detail }) : t("cost.basis", { count, each });
}

/** "$0.134", or "$0.039–$0.134" per image. */
function moneyRange(low: number, high: number, currency: string): string {
  const min = formatMoney(low, currency, true);
  return low === high ? min : t("cost.range", { min, max: formatMoney(high, currency, true) });
}

function qualityLabel(manifest: ModelManifest, id: string): string {
  return manifest.capabilities.quality?.levels.find((l) => l.id === id)?.label ?? id;
}

/**
 * How an edit sent with an "auto" size is priced (a canvas Edit node): at the size the server asks
 * for, its base's shape at the tier (editSizeFor, as the runner's withEditSize does), with the base
 * named as the image being edited. `base.assetId` only marks the request as an edit, and may stand
 * in for an image still to come; without the base's size, the model's default size is priced.
 */
export function editPricing(
  manifest: Pick<ModelManifest, "capabilities">,
  base: { assetId: string; width?: number | undefined; height?: number | undefined },
  tier: ResolutionTier | undefined,
): Pick<EstimateRequest, "size" | "resolution" | "base" | "inputImageSizes"> {
  const ref = { base: { assetId: base.assetId, role: "base" as const } };
  if (!base.width || !base.height) return { ...ref, ...(tier && { resolution: tier }) };
  const fit = editSizeFor(manifest, { width: base.width, height: base.height }, tier);
  const size =
    fit.size.kind === "pixels"
      ? { width: fit.size.width, height: fit.size.height }
      : fit.size.kind === "aspect"
        ? { aspect: fit.size.ratio }
        : undefined;
  return {
    ...ref,
    ...(size && { size }),
    ...(fit.resolution && { resolution: fit.resolution }),
    inputImageSizes: [{ width: base.width, height: base.height }],
  };
}
