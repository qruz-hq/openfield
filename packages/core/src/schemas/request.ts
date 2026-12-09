import { z } from "zod";
import { type AdapterOp, DIAGNOSTIC_LEVELS, EDIT_OPS, type Op } from "../constants";
import { HASH_RE } from "../hash";
import { KEEP_REST_MODES, KEEP_REST_SENSITIVITY } from "../image/keep-rest";
import { MASK_COMPOSITE_MAX_PX } from "../image/mask";
import {
  aspectRatioSchema,
  batchSchema,
  entityIdSchema,
  jobSourceSchema,
  modelKeySchema,
  opSchema,
  outputFormatSchema,
  pixelSizeSchema,
  referenceRoleSchema,
  resolutionTierSchema,
  speedIdSchema,
  ulidSchema,
  videoResolutionSchema,
} from "./common";
import { layerRequestSchema } from "./layers";
import { backgroundSchema } from "./manifest";
import { marksSchema } from "./marks";
import { providerSettingValuesSchema } from "./provider-settings";

// One body for POST /api/generate and POST /api/edit (§0.6, §6.5).

export const sizeSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("auto") }),
  z.object({ kind: z.literal("aspect"), ratio: aspectRatioSchema }),
  z.object({
    kind: z.literal("pixels"),
    width: z.int().min(64).max(16384),
    height: z.int().min(64).max(16384),
  }),
]);

export const referenceInputSchema = z.object({
  assetId: ulidSchema,
  role: referenceRoleSchema,
  /** 0 to 1, only honoured when the model takes weights. */
  weight: z.number().min(0).max(1).optional(),
});

export const maskInputSchema = z.object({
  /** A mask asset: an RGBA PNG at the base image's exact size. Alpha 0 is the area to change (§0.9). */
  assetId: ulidSchema,
  /**
   * Inverting happens when the mask is saved (POST /api/masks), so a request that still asks for
   * it is refused: the model would edit the opposite area.
   */
  invert: z.boolean().optional(),
  // The composite settings below are Openfield's own (core/image/mask.ts). The model gets the
  // stored mask as it is; these decide how much of its result is kept. Absent means the defaults.
  /** Put the original back outside the mask. On unless false. */
  composite: z.boolean().optional(),
  /** Grow the mask by this many pixels before compositing. */
  expandPx: z.int().min(0).max(MASK_COMPOSITE_MAX_PX).optional(),
  /** Soften the mask's edge over this many pixels, outside the expanded mask. */
  featherPx: z.int().min(0).max(MASK_COMPOSITE_MAX_PX).optional(),
  /**
   * How readily the model's changes count as real when the rest is put back (core keep-rest.ts):
   * higher keeps more of them, lower fewer. 0 to 100, 50 by default.
   */
  sensitivity: z.int().min(KEEP_REST_SENSITIVITY.min).max(KEEP_REST_SENSITIVITY.max).optional(),
  /**
   * How the rest is kept: "smart" (the default) follows what the model really changed, "mask"
   * keeps exactly the mask, grown and softened.
   */
  mode: z.enum(KEEP_REST_MODES).optional(),
});

const edgePx = z.int().min(0).max(8192);

/**
 * A video run's own settings (§0.3), on a video model only. Anything left out takes the model's
 * default; normalize() fills every field the model has, so the frozen request says exactly what
 * was sent. The aspect ratio rides on `size`, as for images ("auto" is the company's own choice).
 */
export const videoRequestSchema = z.object({
  /** Whole seconds, one of the model's durations. */
  seconds: z.int().min(1).max(60).optional(),
  resolution: videoResolutionSchema.optional(),
  /** Sound made with the picture, where the model can. */
  audio: z.boolean().optional(),
  /** Keep the camera still, where the model can. */
  cameraFixed: z.boolean().optional(),
  /** The image the video starts on. */
  startFrame: z.object({ assetId: ulidSchema }).optional(),
  /** The image it ends on. Needs a start frame. */
  endFrame: z.object({ assetId: ulidSchema }).optional(),
});

// Kept free of object-level refinements so other packages can pick, omit and extend it.
/** The longest prompt a run sends, words from Prompt nodes included. */
export const GENERATE_PROMPT_MAX = 32_000;
export const NEGATIVE_PROMPT_MAX = 4_000;

export const generateRequestSchema = z.object({
  /** Client ULID, one per job set. A repeat returns the existing job set. */
  idempotencyKey: ulidSchema,
  model: modelKeySchema,
  op: opSchema,

  prompt: z.string().max(GENERATE_PROMPT_MAX),
  negativePrompt: z.string().max(NEGATIVE_PROMPT_MAX).optional(),
  enhancePrompt: z.boolean().optional(),

  size: sizeSpecSchema,
  resolution: resolutionTierSchema.optional(),
  /** A QualityLevel id. */
  quality: z.string().min(1).max(64).optional(),
  background: backgroundSchema.optional(),
  output: z
    .object({ format: outputFormatSchema, compression: z.int().min(0).max(100).optional() })
    .optional(),

  batch: batchSchema,
  /** Null or absent: the server picks one per image when the model supports seeds (§0.11). */
  seed: z.int().min(0).max(2_147_483_647).nullish(),

  references: z.array(referenceInputSchema).max(64).optional(),
  /** Source image for edit, inpaint, outpaint and upscale. */
  base: referenceInputSchema.optional(),
  mask: maskInputSchema.optional(),
  expand: z.object({ top: edgePx, right: edgePx, bottom: edgePx, left: edgePx }).optional(),

  presetId: entityIdSchema.optional(),
  presetStrength: z.number().min(0).max(1).optional(),
  characterId: entityIdSchema.optional(),
  referenceSetId: entityIdSchema.optional(),
  paletteId: entityIdSchema.optional(),
  moderation: z.string().min(1).max(64).optional(),
  /** Video models only. */
  video: videoRequestSchema.optional(),
  /**
   * Points, boxes and shapes on the image being edited (or a reference), for models that read
   * them (capabilities.marks). With marks, a mask's composite is off unless the request turns it on.
   */
  marks: marksSchema.optional(),
  /** A decompose run's settings, on models that separate layers. */
  layers: layerRequestSchema.optional(),

  source: jobSourceSchema,
  canvas: z.object({ canvasId: ulidSchema, nodeId: z.string().min(1).max(64) }).optional(),
  /** Advanced fields, passed to the adapter under the model's own names. */
  providerOptions: z.record(z.string(), z.unknown()).optional(),
  // No speed, by design: the speed comes only from the company's settings (§0.3).
});

/** POST /api/generate */
export const generateBodySchema = generateRequestSchema.extend({ op: z.literal("generate") });
/** POST /api/edit */
export const editBodySchema = generateRequestSchema.extend({ op: z.enum(EDIT_OPS) });

/** What every adapter method receives, after presets, characters and palettes are resolved. */
export const normalizedRequestSchema = generateRequestSchema
  .omit({
    presetId: true,
    presetStrength: true,
    characterId: true,
    referenceSetId: true,
    paletteId: true,
    size: true,
    seed: true,
  })
  .extend({
    jobId: ulidSchema,
    jobSetId: ulidSchema,
    batchIndex: z.int().min(0),
    /** 1 when the runner fans out. */
    batch: batchSchema,
    size: z.union([pixelSizeSchema, z.strictObject({ aspect: aspectRatioSchema })]),
    /** Only filled when the model supports seeds. */
    seed: z.int().min(0).max(4_294_967_295).optional(),
    promptAfterPreset: z.string(),
    manifestVersion: z.string().min(1),
    paramsHash: z.string().regex(HASH_RE),
    // Resolved and frozen at submit (§0.3). The defaults let requests frozen before speeds still parse.
    /** What this model runs at, and what estimate() prices. */
    speed: speedIdSchema.default("standard"),
    /** What the company's settings asked for. Differs when the model doesn't offer it. */
    speedRequested: speedIdSchema.default("standard"),
    /** The resolved company settings. The runner hands them to the adapter as ctx.settings. */
    providerSettings: providerSettingValuesSchema.default({}),
  });

/** POST /api/models/:providerId/:modelId/estimate, for server-side callers and the canvas preview. */
export const estimateBodySchema = generateRequestSchema
  .omit({ idempotencyKey: true, model: true, source: true, canvas: true })
  .partial({ prompt: true, size: true });

export const diagnosticSchema = z.object({
  level: z.enum(DIAGNOSTIC_LEVELS),
  field: z.string().optional(),
  code: z.string().min(1),
  message: z.string(),
});

/**
 * The adapter op a recorded op compiles to (§0.4), or null for local and plugin-only ops.
 * Edits, inpaints and widget edits become an inpaint only when there's a mask and the model can
 * inpaint; otherwise they're a whole-image edit, and normalize() decides what the mask still does.
 * An edit steered by marks (Sketch & point) stays a whole-image edit: its mask is made from the
 * marks and only says what Keep the rest of the image keeps.
 * A decompose reaches the model only when it separates layers itself.
 */
export function adapterOpFor(
  op: Op,
  opts: { hasMask: boolean; canInpaint: boolean; canDecompose?: boolean; hasMarks?: boolean },
): AdapterOp | null {
  switch (op) {
    case "generate":
    case "outpaint":
    case "upscale":
    case "remove_bg":
      return op;
    case "variation":
      return "generate";
    case "edit":
    case "inpaint":
    case "relight":
    case "angles":
    case "enhance":
    case "text_edit":
      return opts.hasMask && opts.canInpaint && !opts.hasMarks ? "inpaint" : "edit";
    case "decompose":
      // Layer separation is a model's own op where it has one, else a plugin's.
      return opts.canDecompose ? "decompose" : null;
    case "crop":
    case "grade":
    case "overlay":
      return null;
  }
}

export type SizeSpec = z.infer<typeof sizeSpecSchema>;
export type VideoRequest = z.infer<typeof videoRequestSchema>;
export type ReferenceInput = z.infer<typeof referenceInputSchema>;
export type MaskInput = z.infer<typeof maskInputSchema>;
export type GenerateRequest = z.infer<typeof generateRequestSchema>;
export type GenerateBody = z.infer<typeof generateBodySchema>;
export type EditBody = z.infer<typeof editBodySchema>;
export type NormalizedRequest = z.infer<typeof normalizedRequestSchema>;
export type EstimateBody = z.infer<typeof estimateBodySchema>;
export type Diagnostic = z.infer<typeof diagnosticSchema>;
