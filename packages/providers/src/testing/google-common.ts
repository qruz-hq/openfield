import { RESOLUTION_TIER_PX, type ResolutionTier, upscaleSize } from "@openfield/core";
import { encodeRgbaPng, gradientPng, hashString, probeImage } from "./png";
import { type FakeEnv, storeMap } from "./types";

// Shared by the fake generateContent, Batch and Files routes: Google's documented tables, request
// checks, the image a request makes, and small response helpers.

const STANDARD = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const TALL_AND_WIDE = ["1:4", "4:1", "1:8", "8:1"];

interface Documented {
  ratios: string[];
  sizes: string[];
  tokens: Record<string, number>;
  /** serviceTier values beyond standard, per the pricing page (2026-09-22). */
  tiers: string[];
  /**
   * Nano Banana 3 and 2.1's fields: thinking at MEDIUM, image search, and (3 only) masks, a
   * background, PNG out, upscale and SVG. Older models refuse them.
   */
  gen3?: "nb3" | "nb21";
}

/** Thinking tokens a call spends, by level and job, near the live runs in README.md. */
const THOUGHTS = { MINIMAL: 300, MEDIUM: 700, HIGH: 3000, layers: 15_000, svg: 8_000 } as const;
/** Pixels a base for a mask edit may have (measured). */
const MASK_MAX_PIXELS = 2048 * 2048;
/** Pixels in a 1K-tier image at most; 8K needs more (model page). */
const ONE_K_TIER_PIXELS = 2048 * 32 * 32;

/** From the resolution tables in the image generation guide and the pricing page (2026-09-23). */
const DOCUMENTED: Record<string, Documented> = {
  "gemini-3-pro-image": {
    ratios: STANDARD,
    sizes: ["1K", "2K", "4K"],
    tokens: { "1K": 1120, "2K": 1120, "4K": 2000 },
    tiers: ["flex", "priority"],
  },
  "gemini-3.1-flash-image": {
    ratios: [...STANDARD, "1:4", "4:1", "1:8", "8:1"],
    sizes: ["512", "1K", "2K", "4K"],
    tokens: { "512": 747, "1K": 1120, "2K": 1680, "4K": 2520 },
    tiers: [],
  },
  "gemini-3.1-flash-lite-image": { ratios: STANDARD, sizes: ["1K"], tokens: { "1K": 1120 }, tiers: [] },
  // Model pages and live calls, 2026-12-09.
  "gemini-nano-banana-3": {
    ratios: [...STANDARD, ...TALL_AND_WIDE],
    sizes: ["1K", "2K", "4K", "8K"],
    tokens: { "1K": 1120, "2K": 1680, "4K": 3780, "8K": 11_340 },
    tiers: [],
    gen3: "nb3",
  },
  "gemini-nano-banana-2.1": {
    ratios: STANDARD,
    sizes: ["1K", "2K", "4K"],
    tokens: { "1K": 1120, "2K": 1680, "4K": 2520 },
    tiers: [],
    gen3: "nb21",
  },
};

type Part = {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  fileData?: { mimeType?: string; fileUri?: string };
  imageMetadata?: { referenceType?: string };
};

export interface GenerateBody {
  contents?: { parts?: Part[] }[];
  generationConfig?: {
    responseModalities?: string[];
    imageConfig?: { aspectRatio?: string; imageSize?: string; background?: string; task?: string };
    responseFormat?: { image?: { mimeType?: string } };
    thinkingConfig?: { thinkingLevel?: string };
  };
  tools?: { googleSearch?: { searchTypes?: Record<string, unknown> } }[];
  serviceTier?: string;
}

/** What an accepted request will produce, worked out before any image is drawn. */
export interface PlannedImage {
  modelId: string;
  width: number;
  height: number;
  /** Image tokens out, for all the images. */
  tokens: number;
  promptTokens: number;
  seed: number;
  /** Images to send back (a layer split's), 1 unless said. */
  count?: number;
  /** Send a layered SVG before the PNG preview, with this many text tokens. */
  svgTextTokens?: number;
  /** Image tokens of the images sent in, billed as input. */
  inputImageTokens?: number;
  thoughts?: number;
  /** Clear the corners: a transparent background, or a layer above the first. */
  transparent?: boolean;
}

export const promptOf = (body: GenerateBody) =>
  body.contents?.[0]?.parts?.map((p) => p.text ?? "").join(" ") ?? "";

/** Files uploaded through the fake Files API, by name ("files/abc"). */
export const files = (env: FakeEnv) =>
  storeMap<string, { mimeType: string; bytes: Uint8Array; displayName: string }>(env, "google:files");

export { storeMap } from "./types";

/**
 * Checks a generateContent body against Google's tables and works out the image it would make:
 * the requested ratio, or the first input image's shape, or a square, as the guide describes.
 */
export function planImage(
  modelId: string,
  body: GenerateBody,
  env: FakeEnv,
  file: (name: string) => { bytes: Uint8Array } | undefined,
): PlannedImage | Response {
  // Preview and dated snapshots answer like their family.
  const family = modelId.replace(/(-preview)?(-\d{2}-\d{4})?$/, "");
  const table = DOCUMENTED[family];
  if (!table) return notFound(`models/${modelId}`);

  const parts = body.contents?.[0]?.parts ?? [];
  if (!parts.length) return badRequest("* GenerateContentRequest.contents: contents is not specified");
  const modalities = body.generationConfig?.responseModalities ?? [];
  if (!modalities.includes("IMAGE")) return badRequest("The model needs IMAGE in responseModalities.");

  const tier = body.serviceTier;
  if (tier !== undefined && !["standard", "unspecified", ...table.tiers].includes(tier)) {
    return badRequest(`Service tier ${tier} is not supported for models/${modelId}.`, "service_tier");
  }

  const gen3 = checkGen3(table, body);
  if (gen3 instanceof Response) return gen3;

  const { aspectRatio, imageSize } = body.generationConfig?.imageConfig ?? {};
  if (aspectRatio !== undefined && !table.ratios.includes(aspectRatio)) {
    return badRequest(
      `Unsupported aspect ratio: ${aspectRatio}`,
      "generation_config.image_config.aspect_ratio",
    );
  }
  if (imageSize !== undefined && !table.sizes.includes(imageSize)) {
    return badRequest(`Unsupported image size: ${imageSize}`, "generation_config.image_config.image_size");
  }

  let firstImage: Uint8Array | undefined;
  for (const part of parts) {
    const uri = part.fileData?.fileUri;
    if (uri) {
      const name = /\/v1beta\/(files\/[^/?]+)/.exec(uri)?.[1] ?? "";
      const uploaded = file(name);
      if (!uploaded) return badRequest(`File ${name || uri} not found.`);
      firstImage ??= uploaded.bytes;
    } else if (part.inlineData?.data) {
      firstImage ??= new Uint8Array(Buffer.from(part.inlineData.data, "base64"));
    }
  }
  const probed = firstImage ? probeImage(firstImage) : null;
  const [rw, rh] = aspectRatio
    ? (aspectRatio.split(":").map(Number) as [number, number])
    : probed
      ? [probed.width, probed.height]
      : [1, 1];
  const size = (imageSize ?? "1K") as ResolutionTier;
  const long = Math.min(RESOLUTION_TIER_PX[size], env.maxEdge);
  const text = promptOf(body);
  const planned: PlannedImage = {
    modelId,
    width: Math.max(1, Math.round(rw >= rh ? long : (long * rw) / rh)),
    height: Math.max(1, Math.round(rw >= rh ? (long * rh) / rw : long)),
    tokens: table.tokens[size] ?? 1120,
    promptTokens: Math.max(1, Math.ceil(text.length / 4)),
    seed: (hashString(text) + env.nextSeed() * 7919) >>> 0,
  };
  return table.gen3 ? planGen3(planned, table, body, probed, env, size) : planned;
}

/** Nano Banana 3 and 2.1's fields, refused where the model lacks them. */
function checkGen3(table: Documented, body: GenerateBody): Response | undefined {
  const config = body.generationConfig ?? {};
  const level = config.thinkingConfig?.thinkingLevel;
  if (level === "MEDIUM" && !table.gen3)
    return badRequest("Thinking level MEDIUM is not supported for this model.");
  const searchTypes = body.tools?.find((t) => t.googleSearch)?.googleSearch?.searchTypes;
  if (searchTypes) {
    const unknown = Object.keys(searchTypes).find((k) => k !== "webSearch" && k !== "imageSearch");
    if (unknown) return badRequest(`Unknown name "${unknown}" at 'tools[0].google_search.search_types'`);
  }
  const nb3 = table.gen3 === "nb3";
  const { background, task } = config.imageConfig ?? {};
  const parts = body.contents?.[0]?.parts ?? [];
  const labelled = parts.some((p) => p.imageMetadata);
  const mime = config.responseFormat?.image?.mimeType;
  if (!nb3 && (background || task || labelled || mime === "IMAGE_PNG")) {
    return badRequest("This model doesn't take a mask, a background, a task or PNG output.");
  }
  if (mime !== undefined && mime !== "IMAGE_PNG" && mime !== "IMAGE_JPEG")
    return badRequest(`Invalid value at 'generation_config.response_format.image.mime_type' (${mime})`);
  if (background !== undefined && !["TRANSPARENT", "OPAQUE", "AUTO"].includes(background))
    return badRequest(`Invalid value at 'generation_config.image_config.background' (${background})`);
  if (task !== undefined && task !== "UPSCALE" && task !== "SVG_LAYERING")
    return badRequest(`Invalid value at 'generation_config.image_config.task' (${task})`);
  if (task === "SVG_LAYERING") {
    if (!config.responseModalities?.includes("TEXT"))
      return badRequest("SVG_LAYERING needs TEXT in responseModalities.");
    if (body.tools?.length) return badRequest("SVG_LAYERING doesn't take tools.");
    if (background === "TRANSPARENT")
      return badRequest("SVG_LAYERING doesn't take a transparent background.");
  }
  if (task === "UPSCALE") {
    if (parts.some((p) => p.text?.trim())) return badRequest("UPSCALE takes no text.");
    if (config.imageConfig?.aspectRatio) return badRequest("UPSCALE takes no aspect ratio.");
    if (!["2K", "4K", "8K"].includes(config.imageConfig?.imageSize ?? ""))
      return badRequest("UPSCALE needs an image size of 2K, 4K or 8K.");
    if (parts.filter((p) => p.inlineData || p.fileData).length !== 1)
      return badRequest("UPSCALE takes one image.");
  }
  if (labelled) {
    const types = parts.map((p) => p.imageMetadata?.referenceType).filter(Boolean);
    if (
      types.filter((t) => t === "BASE_IMAGE").length !== 1 ||
      types.filter((t) => t === "MASK").length !== 1
    )
      return badRequest("A mask edit takes one BASE_IMAGE and one MASK.");
    // Google's own words (live, 2026-12-09).
    const mask = parts.find((p) => p.imageMetadata?.referenceType === "MASK");
    if (mask?.inlineData?.mimeType !== "image/png")
      return badRequest("Mask image must be encoded as lossless PNG (image/png).");
  }
  return undefined;
}

/** What Nano Banana 3 or 2.1 make of a request the checks let through. */
function planGen3(
  planned: PlannedImage,
  table: Documented,
  body: GenerateBody,
  first: { width: number; height: number } | null,
  env: FakeEnv,
  size: ResolutionTier,
): PlannedImage | Response {
  const config = body.generationConfig ?? {};
  const parts = body.contents?.[0]?.parts ?? [];
  const images = parts.filter((p) => p.inlineData || p.fileData);
  const level = config.thinkingConfig?.thinkingLevel as keyof typeof THOUGHTS | undefined;
  const out: PlannedImage = {
    ...planned,
    inputImageTokens: images.length * 1120,
    thoughts: THOUGHTS[level ?? "MINIMAL"] ?? 0,
    transparent: config.imageConfig?.background === "TRANSPARENT",
  };
  const task = config.imageConfig?.task;
  if (task === "UPSCALE") {
    if (!first) return badRequest("UPSCALE needs an image.");
    // An image this fake made is held to maxEdge, so one at that edge stands in for a larger one.
    const capped = Math.max(first.width, first.height) >= env.maxEdge;
    const small =
      first.width * first.height <= ONE_K_TIER_PIXELS && Math.max(first.width, first.height) < 4096;
    if (size === "8K" && !capped && small)
      return badRequest("8K upscale needs an image larger than the 1K tier. Upscale it to 2K first.");
    const made = upscaleSize({ maxPixels: 8192 * 8192 }, size, first);
    const scale = Math.min(1, env.maxEdge / Math.max(made.width, made.height));
    // Measured: the image sent in isn't billed, and no thinking.
    return {
      ...out,
      width: Math.max(1, Math.round(made.width * scale)),
      height: Math.max(1, Math.round(made.height * scale)),
      promptTokens: 1,
      inputImageTokens: 0,
      thoughts: 0,
    };
  }
  const base = parts.find((p) => p.imageMetadata?.referenceType === "BASE_IMAGE");
  if (base) {
    const bytes = base.inlineData?.data
      ? new Uint8Array(Buffer.from(base.inlineData.data, "base64"))
      : undefined;
    const mask = parts.find((p) => p.imageMetadata?.referenceType === "MASK")?.inlineData?.data;
    const b = bytes && probeImage(bytes);
    const m = mask && probeImage(new Uint8Array(Buffer.from(mask, "base64")));
    if (!b || !m) return badRequest("The base and mask must be images.");
    if (b.width !== m.width || b.height !== m.height)
      return badRequest("The mask must be the base image's size.");
    if (b.width * b.height > MASK_MAX_PIXELS)
      return badRequest("The base image is too large for a mask edit.");
    // Measured: the result keeps the base's size, billed at 1K up to 1024 x 1024, else 2K.
    return {
      ...out,
      width: b.width,
      height: b.height,
      tokens: b.width * b.height <= 1024 * 1024 ? table.tokens["1K"]! : table.tokens["2K"]!,
    };
  }
  if (task === "SVG_LAYERING") {
    return { ...out, tokens: planned.tokens * 2, svgTextTokens: 2900, thoughts: THOUGHTS.svg };
  }
  const layers = /exactly (\d+) full-canvas/.exec(promptOf(body));
  if (layers && first) {
    const count = Number(layers[1]);
    return {
      ...out,
      width: first.width,
      height: first.height,
      count,
      tokens: planned.tokens * count,
      thoughts: THOUGHTS.layers,
    };
  }
  return out;
}

/** A GenerateContentResponse with one inline PNG, or a layer split's several, or an SVG and its preview. */
export async function imageResponse(
  planned: PlannedImage,
  opts: { serviceTier?: string; responseId?: boolean; env: FakeEnv },
): Promise<Record<string, unknown>> {
  const parts: Record<string, unknown>[] = [];
  if (planned.svgTextTokens) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${planned.width}" height="${planned.height}"><text x="10" y="40">Fake</text></svg>`;
    parts.push({ inlineData: { mimeType: "image/svg+xml", data: Buffer.from(svg).toString("base64") } });
  }
  for (let i = 0; i < (planned.count ?? 1); i++) {
    const clear = planned.transparent || i > 0;
    const png = clear
      ? await clearCorners(planned.width, planned.height, planned.seed + i)
      : await gradientPng(planned.width, planned.height, planned.seed + i);
    parts.push({ inlineData: { mimeType: "image/png", data: Buffer.from(png).toString("base64") } });
  }
  const input = planned.inputImageTokens ?? 0;
  const text = planned.svgTextTokens ?? 0;
  const thoughts = planned.thoughts ?? 0;
  const prompt = planned.promptTokens + input;
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: planned.tokens + text,
      ...(thoughts && { thoughtsTokenCount: thoughts }),
      totalTokenCount: prompt + planned.tokens + text + thoughts,
      promptTokensDetails: [
        { modality: "TEXT", tokenCount: planned.promptTokens },
        ...(input ? [{ modality: "IMAGE", tokenCount: input }] : []),
      ],
      candidatesTokensDetails: [
        { modality: "IMAGE", tokenCount: planned.tokens },
        ...(text ? [{ modality: "TEXT", tokenCount: text }] : []),
      ],
      ...(opts.serviceTier && { serviceTier: opts.serviceTier }),
    },
    modelVersion: planned.modelId,
    ...(opts.responseId && { responseId: `fake-${opts.env.nextSeed().toString(36)}` }),
  };
}

/** An RGBA PNG, see-through except for a block in the middle: a layer, or a transparent background. */
function clearCorners(width: number, height: number, seed: number): Promise<Uint8Array> {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = Math.floor(height / 4); y < Math.ceil((height * 3) / 4); y++) {
    for (let x = Math.floor(width / 4); x < Math.ceil((width * 3) / 4); x++) {
      const at = (y * width + x) * 4;
      rgba[at] = seed & 255;
      rgba[at + 1] = (seed >> 8) & 255;
      rgba[at + 2] = 128;
      rgba[at + 3] = 255;
    }
  }
  return encodeRgbaPng(width, height, rgba);
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

export function badRequest(message: string, field?: string): Response {
  return json(400, {
    error: {
      code: 400,
      message,
      status: "INVALID_ARGUMENT",
      ...(field && {
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.BadRequest",
            fieldViolations: [{ field, description: message }],
          },
        ],
      }),
    },
  });
}

export function notFound(what: string): Response {
  return json(404, {
    error: {
      code: 404,
      message: `${what} is not found for API version v1beta, or is not supported for generateContent.`,
      status: "NOT_FOUND",
    },
  });
}
