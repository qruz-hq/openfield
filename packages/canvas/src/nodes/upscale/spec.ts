import {
  type ModelKey,
  type ModelListItem,
  modalityOf,
  type PixelSize,
  type ResolutionTier,
  t,
} from "@openfield/core";
import { estimate } from "@openfield/providers/manifest";
import { speedOf } from "../../engine/context-base";
import { scaleEstimate } from "../../engine/cost";
import { imageCount, imagesNow, imagesOf, modelBlocker, planValue } from "../../engine/inputs";
import type {
  EngineContext,
  EngineNode,
  FingerprintParams,
  NodeBlocker,
  NodeEngine,
  PortSpec,
  ResolvedInputs,
  RunCall,
} from "../../engine/types";
import { readModel, readResolution } from "../params";
import type { NodeSpec } from "../registry";

// Upscale (image.upscale, design skTEoWuBgt): a larger, sharper copy of the image coming in, with
// no words, made by a model that upscales (capabilities.upscale, Nano Banana 3 only). It runs as the
// detail view's Upscale does (op "upscale", the image as its base and the tier as its resolution),
// so a tier the image is too small for goes through another first, as one run. The card is the
// Layers card's image, 320 × 240, without the rows.

export interface UpscaleParams {
  model?: ModelKey;
  /** One of the model's tiers. Unset: the model's default. */
  to?: ResolutionTier;
}

/** Design: 320 wide, the image 240 tall, a port either side of its middle. */
export const UPSCALE_WIDTH = 320;
export const UPSCALE_HEIGHT = 240;

export const UPSCALE_PORTS: readonly PortSpec[] = [
  {
    id: "image",
    label: "canvas.nodes.ports.image",
    direction: "in",
    type: "image",
    arity: "single",
    items: "one",
    required: true,
    binding: { to: "base" },
  },
  {
    id: "images",
    label: "canvas.nodes.ports.images",
    direction: "out",
    type: "image",
    arity: "single",
    items: "list",
    required: false,
  },
];

/** Image models that upscale. */
export const upscaleCapable = (m: ModelListItem): boolean =>
  modalityOf(m) === "image" && m.capabilities.ops.upscale && m.capabilities.upscale !== undefined;

/** The model an Upscale node asks for, or the one it starts on: the default model when it upscales. */
export function upscaleModelKeyOf(key: ModelKey | undefined, ctx: EngineContext): ModelKey | null {
  if (key) return key;
  const capable = ctx.models.filter(upscaleCapable);
  const fallback =
    capable.find((m) => m.key === ctx.defaultModel) ?? capable.find((m) => m.ready) ?? capable[0];
  return fallback?.key ?? null;
}

/** The tier a run asks for: the one picked where the model has it, else the model's default. */
export function upscaleTierOf(
  model: ModelListItem | undefined,
  to: ResolutionTier | undefined,
): ResolutionTier | undefined {
  const rules = model?.capabilities.upscale;
  if (!rules) return to;
  return to && rules.tiers.includes(to) ? to : rules.default;
}

/** The long side each tier makes: an image already that long gains nothing from it. */
export const UPSCALE_TIER_SIDE: Partial<Record<ResolutionTier, number>> = {
  "2K": 2048,
  "4K": 4096,
  "8K": 8192,
};

/**
 * Why this model can't take the image to this tier, in words, or null when it can: the model's own
 * limits on what it takes (as the server checks them), or an image already that large.
 */
export function upscaleProblem(
  model: Pick<ModelListItem, "capabilities" | "displayName">,
  tier: ResolutionTier,
  image: PixelSize,
): { problem: "size" | "large"; message: string } | null {
  const rules = model.capabilities.upscale;
  if (!rules) return null;
  const { width, height } = image;
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const px = { width: String(width), height: String(height) };
  if (
    short < rules.minSide ||
    long > rules.maxSide ||
    width * height > rules.maxPixels ||
    long / Math.max(1, short) > rules.maxRatio
  ) {
    return {
      problem: "size",
      message: t("errors.upscaleSize", {
        model: model.displayName,
        min: String(rules.minSide),
        max: String(rules.maxSide),
        ratio: rules.maxRatio,
        ...px,
      }),
    };
  }
  if (long >= (UPSCALE_TIER_SIDE[tier] ?? Number.POSITIVE_INFINITY)) {
    return { problem: "large", message: t("canvas.nodes.upscale.alreadyLarge", { tier, ...px }) };
  }
  return null;
}

/** The size of the one image coming in, where it's known. */
function baseSize(inputs: ResolvedInputs, ctx: EngineContext): PixelSize | undefined {
  const now = imagesNow(imagesOf(inputs, "image"));
  return now.length === 1 ? ctx.imageSize?.(now[0]!) : undefined;
}

/** A list into the image input runs the node once per image, as any single input does. */
const fanOutOf = (inputs: ResolvedInputs): number => Math.max(1, imageCount(imagesOf(inputs, "image")));

function fingerprintParams(node: EngineNode<UpscaleParams>, ctx: EngineContext): FingerprintParams {
  const key = upscaleModelKeyOf(node.params.model, ctx);
  const model = ctx.model(key);
  return {
    params: { to: upscaleTierOf(model, node.params.to) ?? null },
    model: key,
    manifestVersion: model?.manifestVersion ?? null,
    // The same image at the same tier upscales the same, near enough: never pay twice for it.
    cacheable: true,
  };
}

export const upscaleEngine: NodeEngine<UpscaleParams> = {
  fingerprintParams,

  outputs(node, inputs, _ctx, willRun) {
    if (willRun) {
      return {
        images: [{ kind: "pending", nodeId: node.id, port: "images", expected: fanOutOf(inputs) }],
      };
    }
    return { images: (node.result?.assetIds ?? []).map((assetId) => ({ kind: "asset" as const, assetId })) };
  },

  blocker(node, inputs, ctx): NodeBlocker | null {
    const key = upscaleModelKeyOf(node.params.model, ctx);
    const stop = modelBlocker(key, ctx);
    if (stop) return stop;
    const model = ctx.model(key)!;
    if (!upscaleCapable(model)) return { kind: "model_unavailable", model: model.key };
    if (imageCount(imagesOf(inputs, "image")) === 0) return { kind: "missing_input", port: "image" };
    const size = baseSize(inputs, ctx);
    const tier = upscaleTierOf(model, node.params.to);
    const problem = size && tier ? upscaleProblem(model, tier, size) : null;
    return problem ? { kind: "upscale_input", model: model.key, ...problem } : null;
  },

  compile(node, inputs, ctx, fingerprint) {
    const key = upscaleModelKeyOf(node.params.model, ctx)!;
    const model = ctx.model(key)!;
    const tier = upscaleTierOf(model, node.params.to);
    const base = imagesOf(inputs, "image");
    // As POST /api/upscale sends it (upscaleRequest): no words, the image's own shape.
    const call: RunCall = {
      model: key,
      op: "upscale",
      prompt: "",
      size: { kind: "auto" },
      ...(tier && { resolution: tier }),
      batch: 1,
      seed: null,
    };
    const fanOut = fanOutOf(inputs);
    const size = baseSize(inputs, ctx);
    // A small image goes through a smaller tier first: priced in both steps where its size is known.
    const once = estimate(model, {
      op: "upscale",
      batch: 1,
      ...(tier && { resolution: tier }),
      ...(size && { inputImageSizes: [size] }),
      speed: speedOf(ctx, model, "upscale"),
    });
    return {
      ok: true,
      node: {
        item: {
          nodeId: node.id,
          type: node.type,
          typeVersion: node.typeVersion,
          fingerprint,
          model: key,
          params: fingerprintParams(node, ctx).params as Record<string, unknown>,
          inputs: base.length
            ? [{ port: "image", to: "base", arity: "single", values: base.map(planValue) }]
            : [],
          calls: [call],
          cached: null,
        },
        expectedJobs: fanOut,
        estimate: scaleEstimate(once, fanOut),
        fanOut,
      },
    };
  },
};

const BOX = { w: UPSCALE_WIDTH, h: UPSCALE_HEIGHT };

export const upscaleSpec: NodeSpec<UpscaleParams> = {
  type: "image.upscale",
  typeVersion: 1,
  label: "canvas.nodes.upscale.label",
  description: "canvas.nodes.upscale.description",
  keywords: ["upscale", "enlarge", "bigger", "sharpen", "resolution", "2k", "4k", "8k", "super resolution"],
  category: "edit",
  menu: { group: "image", order: 4 },
  // Some model has to upscale.
  listed: (ctx) => ctx.models.some(upscaleCapable),
  size: { ...BOX },
  resizable: false,
  box: () => ({ ...BOX }),
  imageBox: () => ({ ...BOX }),
  annotation: false,
  ports: UPSCALE_PORTS,
  defaults: (ctx) => {
    const model = upscaleModelKeyOf(undefined, ctx);
    return model ? { model } : {};
  },
  parseParams: (raw) => ({
    model: readModel(raw.model),
    to: readResolution(raw.to),
  }),
  runnable: true,
  engine: upscaleEngine,
};
