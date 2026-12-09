import type { AspectRatio, Capabilities, ExtraField, ExtraSchema, ResolutionTier } from "@openfield/core";
import { MARK_KINDS, MARKS_MAX, t } from "@openfield/core";

// Verified against the image generation guide, its resolution tables and the ImageConfig API
// reference on 2026-09-23; Nano Banana 3 and 2.1 against their model pages and live calls on
// 2026-12-09. See README.md for what is still unverified.

/** meta.displayName, and the company name in our copy. */
export const COMPANY = "Google";
export const API_HOST = "generativelanguage.googleapis.com";
export const API_BASE = `https://${API_HOST}/v1beta`;
/** Files API uploads and result downloads live on the same host, under their own prefixes. */
export const UPLOAD_BASE = `https://${API_HOST}/upload/v1beta`;
export const DOWNLOAD_BASE = `https://${API_HOST}/download/v1beta`;

/** Every model's table lists these ten. */
const STANDARD_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const satisfies readonly AspectRatio[];

/** Only the Nano Banana 2 table has these. The PRD assumed Pro had them too; its table doesn't. */
const TALL_AND_WIDE_RATIOS = ["1:4", "4:1", "1:8", "8:1"] as const satisfies readonly AspectRatio[];

// "auto" leaves aspectRatio out, and the model follows the references or makes a square.
export const RATIOS = {
  pro: ["auto", ...STANDARD_RATIOS],
  flash: ["auto", ...STANDARD_RATIOS, ...TALL_AND_WIDE_RATIOS],
  lite: ["auto", ...STANDARD_RATIOS],
  // Nano Banana 3's pixel table has all fourteen; 2.1's lists the standard ten.
  nb3: ["auto", ...STANDARD_RATIOS, ...TALL_AND_WIDE_RATIOS],
  nb21: ["auto", ...STANDARD_RATIOS],
} satisfies Record<string, AspectRatio[]>;

const THINKING: ExtraField = {
  type: "string",
  title: "Thinking",
  description: "Think longer before drawing. Slower, and it may cost a little more.",
  enum: ["minimal", "high"],
  default: "minimal",
};

/** Nano Banana 3 and 2.1 add a middle level, and think at it unless told otherwise. */
const THINKING_3: ExtraField = {
  ...THINKING,
  enum: ["minimal", "medium", "high"],
  default: "medium",
};

const GROUNDING: ExtraField = {
  type: "boolean",
  title: "Search the web",
  description: "Look up current facts before drawing. Google may charge for searches.",
  default: false,
};

const IMAGE_SEARCH: ExtraField = {
  type: "boolean",
  title: "Search images",
  description: "Look at real photos of people, places and products first. Google may charge for searches.",
  default: false,
};

/** "svg" also saves a layered SVG with live text beside the PNG (Nano Banana 3's SVG_LAYERING). */
export const FILE_TYPE_OPTION = "fileType";
const FILE_TYPE: ExtraField = {
  type: "string",
  title: "File type",
  description: "PNG keeps the most detail. SVG adds a file with text you can edit.",
  enum: ["png", "svg"],
  default: "png",
};

// Thinking level is documented for the 3.1 models, 3 and 2.1; web search for all but Lite; image
// search for Nano Banana 2, 3 and 2.1.
export const EXTRAS = {
  pro: { type: "object", properties: { grounding: GROUNDING } },
  flash: {
    type: "object",
    properties: { thinking: THINKING, grounding: GROUNDING, imageSearch: IMAGE_SEARCH },
  },
  lite: { type: "object", properties: { thinking: THINKING } },
  nb3: {
    type: "object",
    properties: {
      thinking: THINKING_3,
      grounding: GROUNDING,
      imageSearch: IMAGE_SEARCH,
      [FILE_TYPE_OPTION]: FILE_TYPE,
    },
  },
  nb21: {
    type: "object",
    properties: { thinking: THINKING_3, grounding: GROUNDING, imageSearch: IMAGE_SEARCH },
  },
} satisfies Record<string, ExtraSchema>;

// Nano Banana 3's own rules, from its model page and the live probes in README.md.

/**
 * Paint area: the base and mask go in labelled (BASE_IMAGE, MASK). Measured: a base up to
 * 2048 × 2048 pixels in all (2304 × 1536 passes, 2400 × 2400 is refused), the shorter side at least
 * 512 (docs), within 8:1, with no transparency. Keep the rest is off by default: the model already
 * leaves the rest within ±1 of the original past about 32 px from the edge.
 */
export const NB3_MASK_EDIT: NonNullable<Capabilities["maskEdit"]> = {
  maxPixels: 2048 * 2048,
  minSide: 512,
  maxRatio: 8,
  opaque: true,
  keepRest: false,
};

/** Patches of 32 px a 2K-tier image has more than (docs): 8K needs one, else it goes via 2K. */
const TWO_K_TIER_PIXELS = 2048 * 32 * 32 + 1;

/** imageConfig.task UPSCALE: no prompt, no aspect ratio, one output per image sent. */
export const NB3_UPSCALE: NonNullable<Capabilities["upscale"]> = {
  tiers: ["2K", "4K", "8K"],
  default: "2K",
  minSide: 16,
  maxSide: 16_384,
  maxPixels: 8192 * 8192,
  maxRatio: 8,
  // 8K needs more than 2,048 patches, or a long side of 4096 or more (model page).
  steps: [{ tier: "8K", minPixels: TWO_K_TIER_PIXELS, minLongSide: 4096, via: "2K" }],
};

/**
 * Prompt-driven layers: 3 to 6 full-canvas images, the filled-in background first. The count goes
 * in the prompt and isn't always followed.
 */
export const NB3_LAYERS: NonNullable<Capabilities["layers"]> = {
  sizes: ["auto", "1K", "2K", "4K"],
  default: "auto",
  mimeTypes: ["image/png", "image/jpeg", "image/webp"],
  maxBytes: 20_000_000,
  minPixels: 512 * 512,
  maxPixels: 4096 * 4096,
  maxRatio: 8,
  maxLayers: 6,
  choose: { min: 3, default: 4 },
  countsBase: true,
};

interface GeminiCapabilityOptions {
  displayName: string;
  ratios: AspectRatio[];
  tiers: ResolutionTier[];
  extraSchema: ExtraSchema;
  unsupported?: Capabilities["unsupported"];
  /** Nano Banana 3: Paint area, transparency, PNG out, layers and upscale. */
  nb3?: boolean;
  /** Sketch & point: every mark kind, drawn onto the image with its number (marks.ts). */
  marks?: boolean;
  /** For layers, an SVG, an upscale and the largest sizes. */
  heavyRequestTimeoutMs?: number;
}

export function geminiCapabilities(opts: GeminiCapabilityOptions): Capabilities {
  const nb3 = opts.nb3 === true;
  return {
    ops: {
      textToImage: true,
      imageEdit: true,
      // Only Nano Banana 3 takes a mask. On the rest a masked edit runs as a whole-image edit, and
      // Openfield puts back everything outside the mask afterwards (§0.9).
      inpaint: nb3,
      outpaint: false,
      upscale: nb3,
      removeBackground: false,
      detectText: false,
      decomposeLayers: nb3,
    },
    references: {
      supported: true,
      // "Up to 14 reference images" on all three. The role goes in the prompt, not on the wire.
      max: 14,
      roles: ["subject", "style", "composition", "palette"],
      mimeTypes: ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"],
      // One guide caps a whole inline request at 20 MB, another at 100 MB. Per image, 20 MB is safe.
      maxBytes: 20_000_000,
      weights: false,
      strengthMode: "none",
    },
    size: { mode: "aspect", ratios: opts.ratios, default: "auto" },
    resolution: { tiers: opts.tiers, default: "1K" },
    // generationConfig.candidateCount exists, but nothing documents it for image models, and the
    // guide warns the model "won't always follow the exact number of image outputs". So: one call
    // per image.
    batch: { max: 4, native: false },
    // generationConfig.seed exists, but reproducible images aren't documented for these models.
    seed: { supported: false, echoed: false },
    negativePrompt: false,
    promptEnhance: "openfield",
    styleStrength: false,
    // imageConfig.background; a transparent image always comes back as a PNG.
    ...(nb3 && { background: { values: ["auto", "opaque", "transparent"], default: "auto" as const } }),
    transparency: nb3,
    streaming: { partialImages: false, progressPercent: false },
    // Nano Banana 3 takes responseFormat.image.mimeType IMAGE_PNG (live, 2026-12-09). The others
    // answer JPEG, the only type their docs name. Bytes are stored as returned either way.
    output: nb3 ? { formats: ["png", "jpeg"], default: "png" } : { formats: ["jpeg"], default: "jpeg" },
    safety: { notices: ["Images include a hidden AI watermark."] },
    identity: { nativeCharacterRefs: false, nativeStylePresets: false },
    // From the PRD's research. Not yet measured over 10 runs (§6.12 rule 7).
    limits: {
      requestTimeoutMs: 120_000,
      ...(opts.heavyRequestTimeoutMs && { heavyRequestTimeoutMs: opts.heavyRequestTimeoutMs }),
      typicalLatencyMs: [3000, 9000],
      maxConcurrent: 4,
    },
    // Model, aspect, size, Enhance, batch, as the composer design shows; then the rest.
    controlOrder: [
      "model",
      "aspect",
      "resolution",
      "promptEnhance",
      "batch",
      "seed",
      "negativePrompt",
      ...(nb3 ? (["background"] as const) : []),
      "advanced",
    ],
    extraSchema: opts.extraSchema,
    emulated: ["batch", "negativePrompt"],
    unsupported: {
      seed: { reason: t("composer.chips.seed.unsupported", { model: opts.displayName }) },
      ...opts.unsupported,
    },
    unsupportedParamPolicy: "drop-with-warning",
    ...((opts.marks || nb3) && { marks: { kinds: [...MARK_KINDS], max: MARKS_MAX, drawn: true } }),
    ...(nb3 && { layers: NB3_LAYERS, maskEdit: NB3_MASK_EDIT, upscale: NB3_UPSCALE }),
  };
}
