import {
  BACKGROUND_VALUES,
  type Background,
  type ModelKey,
  type ModelListItem,
  OUTPUT_FORMATS,
  type OutputFormat,
  type SizeSpec,
} from "@openfield/core";
import { advancedRequest, estimateRun } from "@openfield/providers/manifest";
import { speedOf } from "../../engine/context-base";
import {
  imageCount,
  imagesOf,
  joinPrompt,
  modelBlocker,
  modelKeyOf,
  planValue,
  referenceBlocker,
  textOf,
} from "../../engine/inputs";
import type {
  EngineContext,
  EngineNode,
  FingerprintParams,
  NodeEngine,
  PortSpec,
  ResolvedInputs,
  RunCall,
} from "../../engine/types";
import {
  readBatch,
  readBoolean,
  readModel,
  readQuality,
  readRecord,
  readResolution,
  readSeed,
  readSize,
  readString,
  type SeedParam,
} from "../params";
import type { NodeSpec } from "../registry";
import { CARD_WIDTH, imageCardBox } from "./card-size";
import { newNodeSize, resolveFor, type SizeParams, wireSettings } from "./settings";

// Generate (design Y5jjx): the canvas's composer. A prompt from upstream plus its own text,
// reference images in connection order, and the model's settings (in the inspector). The node is
// an image card whose box follows its image, or the chosen aspect ratio before there is one.
// Style waits for M4-20.

export interface GenerateParams extends SizeParams {
  model?: ModelKey;
  /** The node's own text, after anything upstream ("Add to the prompt"). */
  prompt: string;
  batch: number;
  seed: SeedParam;
  enhancePrompt: boolean;
  providerOptions: Record<string, unknown>;
  /** Advanced's Transparent background, on models that draw one (Nano Banana 3). Unset: the model's. */
  background?: Background;
  /** Advanced's file type when it's a format (JPEG or PNG). Unset: the model's. */
  output?: OutputFormat;
}

/**
 * What a run sends for the node's Advanced settings, as the composer sends them (advancedRequest):
 * the model's own fields (a layered SVG drops search and thinking), the background and the format.
 * Options the model doesn't list go as they are.
 */
export function generateExtras(
  model: ModelListItem,
  p: Pick<GenerateParams, "providerOptions" | "background" | "output">,
): Pick<RunCall, "providerOptions" | "background" | "output"> {
  const listed = model.capabilities.extraSchema?.properties ?? {};
  const shared = advancedRequest(model.capabilities, p.providerOptions, {
    ...(p.background && { background: p.background }),
    ...(p.output && { output: p.output }),
  });
  const own = Object.fromEntries(Object.entries(p.providerOptions).filter(([id]) => !(id in listed)));
  const providerOptions = { ...own, ...shared.providerOptions };
  return {
    ...(Object.keys(providerOptions).length && { providerOptions }),
    ...(shared.background && { background: shared.background }),
    ...(shared.output && { output: shared.output }),
  };
}

export const GENERATE_PORTS: readonly PortSpec[] = [
  {
    id: "prompt",
    label: "canvas.nodes.ports.prompt",
    direction: "in",
    type: "text",
    arity: "single",
    items: "one",
    required: false,
    binding: { to: "prompt" },
  },
  {
    id: "input_images",
    label: "canvas.nodes.ports.referenceImages",
    direction: "in",
    type: "image",
    arity: "multi",
    items: "one",
    required: false,
    binding: { to: "references", role: "subject" },
  },
  // The Style node (M4-20) turns this on. Until then its slot stays empty, so Prompt sits 36 above
  // the middle and Reference images level with the output (design Y5jjx).
  {
    id: "preset",
    label: "canvas.nodes.ports.style",
    direction: "in",
    type: "preset",
    arity: "single",
    items: "one",
    required: false,
    hidden: true,
    keepSlot: true,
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

/** Upstream text, then the node's own. */
export const generatePrompt = (node: EngineNode<GenerateParams>, inputs: ResolvedInputs): string =>
  joinPrompt([...textOf(inputs, "prompt"), node.params.prompt]);

/** A pinned seed, only where the model takes seeds (§0.11). */
export function pinnedSeed(model: ModelListItem | undefined, seed: SeedParam): number | null {
  return model?.capabilities.seed.supported && seed.mode === "fixed" ? (seed.value ?? 0) : null;
}

function fingerprintParams(node: EngineNode<GenerateParams>, ctx: EngineContext): FingerprintParams {
  const p = node.params;
  const key = modelKeyOf(p.model, ctx);
  const model = ctx.model(key);
  // A layered SVG drops thinking and search when it runs, so a level left over from before hashes
  // as the run it makes. Only SVG nodes, so every other node keeps the hash it had.
  const sent =
    model && p.providerOptions.fileType === "svg" ? generateExtras(model, p).providerOptions : undefined;
  const common = {
    prompt: p.prompt.trim(),
    enhancePrompt: p.enhancePrompt,
    providerOptions: sent ?? p.providerOptions,
    // Only a node that set them says so, so every other node hashes as it always has.
    ...(p.background && { background: p.background }),
    ...(p.output && { output: p.output }),
  };
  if (!model) {
    return {
      params: {
        ...common,
        size: p.size ?? null,
        resolution: p.resolution ?? null,
        quality: p.quality ?? null,
        batch: p.batch,
        seed: p.seed.mode === "fixed" ? (p.seed.value ?? 0) : "random",
      },
      model: key,
      manifestVersion: null,
      cacheable: true,
    };
  }
  // Unset and "set to the default" resolve to the same values, so they hash the same.
  const resolved = resolveFor(model, p, p.batch);
  const wire = wireSettings(model, resolved);
  const seed = pinnedSeed(model, p.seed);
  return {
    params: {
      ...common,
      size: wire.size,
      resolution: wire.resolution ?? null,
      quality: wire.quality ?? null,
      batch: resolved.batch,
      seed: seed ?? "random",
    },
    model: key,
    manifestVersion: model.manifestVersion,
    // A model with seeds gives a new image per run unless one is pinned.
    cacheable: !(model.capabilities.seed.supported && seed === null),
  };
}

export const generateEngine: NodeEngine<GenerateParams> = {
  fingerprintParams,

  outputs(node, inputs, ctx, willRun) {
    const prompt = generatePrompt(node, inputs);
    if (willRun) {
      const model = ctx.model(modelKeyOf(node.params.model, ctx));
      const expected = model ? resolveFor(model, node.params, node.params.batch).batch : node.params.batch;
      return { images: [{ kind: "pending", nodeId: node.id, port: "images", expected, prompt }] };
    }
    return {
      images: (node.result?.assetIds ?? []).map((assetId) => ({ kind: "asset" as const, assetId, prompt })),
    };
  },

  blocker(node, inputs, ctx) {
    const key = modelKeyOf(node.params.model, ctx);
    const stop = modelBlocker(key, ctx);
    if (stop) return stop;
    const count = imageCount(imagesOf(inputs, "input_images"));
    // Either words or at least one reference image (normalize() takes either).
    if (!generatePrompt(node, inputs) && count === 0) return { kind: "no_prompt" };
    return referenceBlocker(ctx.model(key)!, count);
  },

  compile(node, inputs, ctx, fingerprint) {
    const key = modelKeyOf(node.params.model, ctx)!;
    const model = ctx.model(key)!;
    const p = node.params;
    const prompt = generatePrompt(node, inputs);
    const resolved = resolveFor(model, p, p.batch);
    const images = imagesOf(inputs, "input_images");
    const call: RunCall = {
      model: key,
      op: "generate",
      prompt,
      ...wireSettings(model, resolved),
      batch: resolved.batch,
      seed: pinnedSeed(model, p.seed),
      ...(p.enhancePrompt && { enhancePrompt: true }),
      ...generateExtras(model, p),
    };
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
          inputs: images.length
            ? [
                {
                  port: "input_images",
                  to: "references",
                  role: "subject",
                  arity: "multi",
                  values: images.map(planValue),
                },
              ]
            : [],
          calls: [call],
          cached: null,
        },
        expectedJobs: resolved.batch,
        // Every image on its reference input is sent in and billed, those still to come too.
        estimate: estimateRun(
          model,
          resolved,
          prompt,
          speedOf(ctx, model),
          { ...call, inputImages: imageCount(images) },
          ctx.askPrice,
        ),
        fanOut: 1,
      },
    };
  },
};

export const generateSpec: NodeSpec<GenerateParams> = {
  type: "image.generate",
  typeVersion: 1,
  label: "canvas.nodes.generate.label",
  description: "canvas.nodes.generate.description",
  keywords: ["image", "create", "model", "make"],
  category: "generate",
  menu: { group: "image", order: 0 },
  // Auto's square, until the node has an aspect ratio or an image (card-size.ts). The editor's
  // box follows the image on show, which only the browser has measured (card-media.ts).
  size: { w: CARD_WIDTH, h: CARD_WIDTH },
  resizable: false,
  imageBox: imageCardBox,
  annotation: false,
  ports: GENERATE_PORTS,
  defaults: (ctx) => ({
    ...(ctx.defaultModel && { model: ctx.defaultModel }),
    ...newNodeSize(ctx),
    prompt: "",
    batch: ctx.defaultBatch ?? 1,
    seed: { mode: "random" },
    enhancePrompt: false,
    providerOptions: {},
  }),
  parseParams: (raw) => ({
    model: readModel(raw.model),
    prompt: readString(raw, "prompt"),
    size: readSize(raw.size) as SizeSpec | undefined,
    resolution: readResolution(raw.resolution),
    quality: readQuality(raw.quality),
    batch: readBatch(raw.batch, 1),
    seed: readSeed(raw.seed),
    enhancePrompt: readBoolean(raw, "enhancePrompt"),
    providerOptions: readRecord(raw.providerOptions),
    ...(readBackground(raw.background) && { background: readBackground(raw.background) }),
    ...(readOutput(raw.output) && { output: readOutput(raw.output) }),
  }),
  optionalSettings: ["background", "output"],
  runnable: true,
  engine: generateEngine,
};

const readBackground = (value: unknown): Background | undefined =>
  typeof value === "string" && (BACKGROUND_VALUES as readonly string[]).includes(value)
    ? (value as Background)
    : undefined;

const readOutput = (value: unknown): OutputFormat | undefined =>
  typeof value === "string" && (OUTPUT_FORMATS as readonly string[]).includes(value)
    ? (value as OutputFormat)
    : undefined;
