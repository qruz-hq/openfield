import { z } from "zod";
import { jobSourceSchema, modelKeySchema, resolutionTierSchema, ulidSchema } from "./common";

// Upscale: a model makes a larger copy of one library image (Nano Banana 3). The run lands like any
// edit (op "upscale"), as a new library image linked to the one it came from.

/**
 * POST /api/upscale. The same run as POST /api/edit with op "upscale", the image as its base and
 * `to` as its resolution. A tier the image is too small for runs in two steps (capabilities.upscale.steps).
 */
export const upscaleBodySchema = z.object({
  idempotencyKey: ulidSchema,
  model: modelKeySchema,
  /** The image to upscale. */
  image: ulidSchema,
  /** One of the model's capabilities.upscale.tiers. */
  to: resolutionTierSchema,
  source: jobSourceSchema.default("detail_editor"),
  canvas: z.object({ canvasId: ulidSchema, nodeId: z.string().min(1).max(64) }).optional(),
});

/** What an upscale records in its image's opParams.upscale. */
export const upscaleOpParamsSchema = z.object({
  to: resolutionTierSchema,
  /** The tier it went through first when it ran in two steps ("2K" on the way to 8K). */
  via: resolutionTierSchema.optional(),
  /** The size of the image it came from. */
  from: z.object({ width: z.int().positive(), height: z.int().positive() }),
});

export type UpscaleBody = z.input<typeof upscaleBodySchema>;
export type UpscaleOpParams = z.infer<typeof upscaleOpParamsSchema>;
