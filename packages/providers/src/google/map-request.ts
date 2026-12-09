import type { AspectRatio, ModelManifest, NormalizedRequest, SpeedId } from "@openfield/core";
import { FILE_TYPE_OPTION } from "./capabilities";

// NormalizedRequest to a generateContent body. Pure, so golden tests can snapshot it.
//
// generateContent, not the newer Interactions API: Google says generateContent "remains fully
// supported", it's stateless (Interactions stores history unless told not to), and it's what
// the PRD specifies. Field names are the camelCase JSON form from the API reference; Nano Banana 3's
// were confirmed live on 2026-12-09 (README.md).

export interface InlineImage {
  mimeType: string;
  /** Base64. Built inside the adapter from ctx.assets bytes, never passed in by callers. */
  data: string;
}

/** A file uploaded once through the Files API, used by batch requests over the inline size limit. */
export interface FileRef {
  mimeType: string;
  fileUri: string;
}

/** Nano Banana 3's Paint area labels the image it edits and its mask, beside inlineData. */
export type ReferenceType = "BASE_IMAGE" | "MASK";

export type GeminiPart =
  | { text: string }
  | { inlineData: InlineImage; imageMetadata?: { referenceType: ReferenceType } }
  | { fileData: FileRef };

/** The generateContent value for a sync speed. Standard leaves the field out; Batch has its own endpoint. */
export type ServiceTier = "flex" | "priority";

type ThinkingLevel = "MINIMAL" | "MEDIUM" | "HIGH";

export interface ImageConfig {
  aspectRatio?: string;
  imageSize?: string;
  /** Nano Banana 3: TRANSPARENT always answers a PNG. */
  background?: "TRANSPARENT" | "OPAQUE";
  /** Nano Banana 3's other jobs: a larger copy, or a layered SVG with a PNG preview. */
  task?: "UPSCALE" | "SVG_LAYERING";
}

export interface GeminiRequest {
  contents: { role: "user"; parts: GeminiPart[] }[];
  generationConfig: {
    // Image only, so there's no conversational text to pay for or throw away. An SVG comes back
    // as text, so it asks for both.
    responseModalities: ["IMAGE"] | ["TEXT", "IMAGE"];
    imageConfig?: ImageConfig;
    /** The output type, as an enum ("image/png" is refused). Without it Nano Banana 3 answers JPEG. */
    responseFormat?: { image: { mimeType: "IMAGE_PNG" | "IMAGE_JPEG" } };
    thinkingConfig?: { thinkingLevel: ThinkingLevel };
  };
  /** googleSearch {} searches the web; searchTypes picks web, images or both (confirmed field names). */
  tools?: {
    googleSearch: {
      searchTypes?: { webSearch?: Record<string, never>; imageSearch?: Record<string, never> };
    };
  }[];
  /** Top level, beside contents, never inside generationConfig (§6.13). */
  serviceTier?: ServiceTier;
}

export function serviceTierFor(speed: SpeedId): ServiceTier | undefined {
  return speed === "flex" || speed === "priority" ? speed : undefined;
}

/** What a request asks Nano Banana 3 for besides an image: a layered SVG. */
export const wantsSvg = (manifest: ModelManifest, req: Pick<NormalizedRequest, "op" | "providerOptions">) =>
  (req.op === "generate" || req.op === "edit") &&
  FILE_TYPE_OPTION in (manifest.capabilities.extraSchema?.properties ?? {}) &&
  req.providerOptions?.[FILE_TYPE_OPTION] === "svg";

/**
 * `images` is the edit base (when there is one) followed by the references, in order. Their
 * roles are already written into the prompt (§0.8); Gemini has no per-image role field. `prompt`
 * replaces the request's own when marks were written into it.
 */
export function toGeminiRequest(
  manifest: ModelManifest,
  req: NormalizedRequest,
  images: InlineImage[],
  opts: { serviceTier?: ServiceTier; prompt?: string } = {},
): GeminiRequest {
  const caps = manifest.capabilities;
  const svg = wantsSvg(manifest, req);
  const parts: GeminiPart[] = [];
  const prompt = (opts.prompt ?? req.promptAfterPreset).trim();
  if (prompt) parts.push({ text: prompt });
  for (const image of images) parts.push({ inlineData: image });

  const imageConfig: ImageConfig = {};
  const aspect = aspectOf(req);
  if (aspect && aspect !== "auto") imageConfig.aspectRatio = aspect;
  // Tier names match the wire values ("512", "1K", "2K", "4K", "8K"; uppercase K is required).
  // A single-tier model gets no imageSize, in case it rejects a setting it doesn't offer.
  const tiers = caps.resolution?.tiers ?? [];
  if (req.resolution && tiers.length > 1 && tiers.includes(req.resolution))
    imageConfig.imageSize = req.resolution;

  const body: GeminiRequest = {
    contents: [{ role: "user", parts }],
    generationConfig: { responseModalities: svg ? ["TEXT", "IMAGE"] : ["IMAGE"] },
  };
  if (svg) {
    // One turn, no search tools and no transparency (model page).
    imageConfig.task = "SVG_LAYERING";
  } else {
    const transparent = caps.transparency && req.background === "transparent";
    if (transparent) imageConfig.background = "TRANSPARENT";
    else if (caps.background && req.background === "opaque") imageConfig.background = "OPAQUE";
    const png = transparent || (req.output?.format ?? caps.output.default) === "png";
    if (caps.output.formats.includes("png")) {
      body.generationConfig.responseFormat = { image: { mimeType: png ? "IMAGE_PNG" : "IMAGE_JPEG" } };
    }
  }
  if (Object.keys(imageConfig).length) body.generationConfig.imageConfig = imageConfig;

  const thinking = thinkingOf(manifest, req, svg ? "HIGH" : undefined);
  if (thinking) body.generationConfig.thinkingConfig = { thinkingLevel: thinking };
  const tools = svg ? undefined : searchTools(manifest, req);
  if (tools) body.tools = tools;
  if (opts.serviceTier) body.serviceTier = opts.serviceTier;
  return body;
}

/**
 * Nano Banana 3's Paint area: the prompt, then the base and its mask labelled as such, then any
 * references. No size or aspect ratio: the result keeps the base's own size (measured), and it's
 * always asked for as a PNG so nothing outside the mask picks up JPEG noise.
 */
export function toMaskEditRequest(
  manifest: ModelManifest,
  req: NormalizedRequest,
  inputs: { base: InlineImage; mask: InlineImage; references: InlineImage[] },
  opts: { serviceTier?: ServiceTier } = {},
): GeminiRequest {
  const parts: GeminiPart[] = [];
  const prompt = req.promptAfterPreset.trim();
  if (prompt) parts.push({ text: prompt });
  parts.push({ inlineData: inputs.base, imageMetadata: { referenceType: "BASE_IMAGE" } });
  parts.push({ inlineData: inputs.mask, imageMetadata: { referenceType: "MASK" } });
  for (const image of inputs.references) parts.push({ inlineData: image });
  const body: GeminiRequest = {
    contents: [{ role: "user", parts }],
    generationConfig: { responseModalities: ["IMAGE"], responseFormat: { image: { mimeType: "IMAGE_PNG" } } },
  };
  const thinking = thinkingOf(manifest, req);
  if (thinking) body.generationConfig.thinkingConfig = { thinkingLevel: thinking };
  const tools = searchTools(manifest, req);
  if (tools) body.tools = tools;
  if (opts.serviceTier) body.serviceTier = opts.serviceTier;
  return body;
}

/** Layers Nano Banana 3 makes when nobody says, the background included. */
export const DEFAULT_LAYERS = 4;

/**
 * The words that ask Nano Banana 3 for `count` layers, the background included. Layers are
 * prompt-driven (no field), full-canvas and in z-order, as the model page describes them. The
 * person's own words, if any, say which parts to separate.
 */
export function layersPrompt(count: number, what?: string): string {
  const others = count - 1;
  const parts = what?.trim()
    ? `Separate these parts: ${what.trim().replace(/[.\s]+$/, "")}.`
    : "Pick the main parts of the picture yourself: objects, figures, blocks of text or graphics.";
  return [
    `Separate this image into exactly ${count} full-canvas, registered layers, listed from the bottom up.`,
    "Layer 0 is the background, with everything in front of it removed and the gaps filled in.",
    `Each of the other ${others} ${others === 1 ? "layer holds" : "layers holds"} one main part of the picture at exactly its original position and size, fully transparent everywhere else.`,
    parts,
    "Do not re-center, enlarge or crop any layer. Return one image per layer, background first.",
  ].join(" ");
}

/**
 * A layer split: the words, then the image. Always PNG, so layers keep their transparency; thinks
 * hard, as the model page advises; background left to the model (TRANSPARENT would clear layer 0
 * too). "auto" sends no size, so the layers come out at the image's own.
 */
export function toLayersRequest(req: NormalizedRequest, image: InlineImage, count: number): GeminiRequest {
  const size = req.layers?.size;
  return {
    contents: [
      { role: "user", parts: [{ text: layersPrompt(count, req.promptAfterPreset) }, { inlineData: image }] },
    ],
    generationConfig: {
      responseModalities: ["IMAGE"],
      ...(size && size !== "auto" && { imageConfig: { imageSize: size } }),
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
      thinkingConfig: { thinkingLevel: "HIGH" },
    },
  };
}

/**
 * An upscale: the image alone, no words and no aspect ratio (either is refused), to a tier. Thinking
 * and tools have no effect, so neither is sent. It answers in the image's own type.
 */
export function toUpscaleRequest(image: InlineImage, tier: string): GeminiRequest {
  return {
    contents: [{ role: "user", parts: [{ inlineData: image }] }],
    generationConfig: { responseModalities: ["IMAGE"], imageConfig: { task: "UPSCALE", imageSize: tier } },
  };
}

/** The thinking level asked for, in the enum's canonical JSON form, when this model declares one. */
function thinkingOf(
  manifest: ModelManifest,
  req: NormalizedRequest,
  force?: ThinkingLevel,
): ThinkingLevel | undefined {
  const field = manifest.capabilities.extraSchema?.properties.thinking;
  if (field?.type !== "string") return undefined;
  if (force) return force;
  const asked = req.providerOptions?.thinking;
  const level = typeof asked === "string" && field.enum?.includes(asked) ? asked : undefined;
  // Older models only ever sent a level that was asked for; 3 and 2.1 send their default too, so
  // the frozen request says how hard it thought.
  const chosen = level ?? (field.enum?.includes("medium") ? field.default : undefined);
  return chosen === "minimal"
    ? "MINIMAL"
    : chosen === "medium"
      ? "MEDIUM"
      : chosen === "high"
        ? "HIGH"
        : undefined;
}

/**
 * Search grounding, only where the model declares it. Web search alone stays the bare
 * googleSearch {} the older models were sent; image search names its type.
 */
function searchTools(manifest: ModelManifest, req: NormalizedRequest): GeminiRequest["tools"] {
  const extras = manifest.capabilities.extraSchema?.properties ?? {};
  const web = "grounding" in extras && req.providerOptions?.grounding === true;
  const images = "imageSearch" in extras && req.providerOptions?.imageSearch === true;
  if (!web && !images) return undefined;
  if (!images) return [{ googleSearch: {} }];
  return [{ googleSearch: { searchTypes: { ...(web && { webSearch: {} }), imageSearch: {} } } }];
}

function aspectOf(req: NormalizedRequest): AspectRatio | undefined {
  return "aspect" in req.size ? req.size.aspect : undefined;
}
