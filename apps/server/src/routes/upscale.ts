import { zValidator } from "@hono/zod-validator";
import {
  type GenerateRequest,
  type JobSetAccepted,
  type UpscaleBody,
  upscaleBodySchema,
} from "@openfield/core";
import { Hono } from "hono";
import type { Env } from "../context";
import { onInvalid } from "../http/errors";

// POST /api/upscale: a larger copy of one library image, made by a model that upscales
// (capabilities.upscale). The same run as POST /api/edit with op "upscale", so it lands as a new
// image linked to its source, priced and checked the same way.
export const upscaleRoutes = new Hono<Env>().post(
  "/upscale",
  zValidator("json", upscaleBodySchema, onInvalid),
  async (c) => {
    const accepted = await c.var.svc.runner.createJobSet(upscaleRequest(c.req.valid("json")));
    return c.json(accepted satisfies JobSetAccepted, 202);
  },
);

/** An upscale as the edit it runs as: no words, the image as its base, the tier as its resolution. */
export function upscaleRequest(body: UpscaleBody): GenerateRequest {
  return {
    idempotencyKey: body.idempotencyKey,
    model: body.model,
    op: "upscale",
    prompt: "",
    base: { assetId: body.image, role: "base" },
    resolution: body.to,
    size: { kind: "auto" },
    batch: 1,
    source: body.source ?? "detail_editor",
    ...(body.canvas && { canvas: body.canvas }),
  };
}
