import {
  adapterOpFor,
  compositeSettingsOf,
  formatBytes,
  type GenerateRequest,
  type ModelManifest,
  type Op,
  type PixelSize,
  type ReferenceInput,
  type ResolutionTier,
  type SizeSpec,
  t,
} from "@openfield/core";
import { type AssetRow, type Db, getAsset, getAssets } from "@openfield/db";
import { editSizeFor, shapeOf } from "@openfield/providers/manifest";
import {
  editableImage,
  type MaskDeps,
  requireMaskableSize,
  requireSameSize,
  requireUpright,
} from "../files/mask";
import { loadSharp } from "../files/sharp";
import { ApiFailure } from "../http/errors";

// The images an edit sends in, checked when the run is asked for, before anything is spent
// (§0.9), and what's priced and asked of the model from their sizes. The runner and the estimate
// route share these, so a price shown before an edit is the price the run records.

/**
 * An edit's base, checked: a live image, never a video or a mask. With a mask, the mask must be a
 * saved one the base's exact size, and the base must be stored upright. Throws an ApiFailure that
 * names the field. Undefined when the request isn't an edit or has no base (normalize says so).
 */
export async function checkEditInputs(
  deps: MaskDeps,
  req: Pick<GenerateRequest, "op" | "base" | "mask">,
): Promise<AssetRow | undefined> {
  if (req.op === "generate" || !req.base) return undefined;
  const base = editableImage(deps.db, req.base.assetId, "base");
  if (!req.mask) return base;
  requireMaskableSize(base, "base");
  const id = req.mask.assetId;
  const mask = getAsset(deps.db, id);
  if (!mask) {
    throw new ApiFailure(400, "bad_request", `No mask ${id}`, {
      field: "mask",
      userMessage: t("masks.maskGone"),
    });
  }
  if (mask.kind !== "mask") {
    throw new ApiFailure(400, "bad_request", `${id} is a ${mask.kind} image, not a saved mask`, {
      field: "mask",
      userMessage: t("masks.notMask"),
    });
  }
  requireSameSize(mask, base);
  await requireUpright(deps.ingest, base, "base");
  return base;
}

/**
 * A layer separation's one image, checked against the model's layer rules now, so a file it can't
 * separate is refused before anything is spent: a PNG or JPEG, big enough, not too long and thin.
 */
export function requireLayerInput(manifest: ModelManifest, base: AssetRow): void {
  const rules = manifest.capabilities.layers;
  if (!rules) {
    throw new ApiFailure(400, "bad_request", `${manifest.displayName} doesn't separate layers`, {
      field: "model",
      userMessage: t("errors.capability_unsupported.reason"),
    });
  }
  const pixels = base.width * base.height;
  if (!rules.mimeTypes.includes(base.mime) || pixels < rules.minPixels || pixels > rules.maxPixels) {
    throw new ApiFailure(
      400,
      "bad_request",
      `A ${base.mime} of ${base.width}x${base.height} can't be separated`,
      {
        field: "base",
        userMessage: t("errors.layerImage"),
      },
    );
  }
  const long = Math.max(base.width, base.height);
  if (long / Math.max(1, Math.min(base.width, base.height)) > rules.maxRatio) {
    throw new ApiFailure(
      400,
      "bad_request",
      `${base.width}x${base.height} is too long and thin to separate`,
      {
        field: "base",
        userMessage: t("errors.layerShape"),
      },
    );
  }
  if (base.bytes > rules.maxBytes) {
    throw new ApiFailure(413, "payload_too_large", `The base ${base.id} is ${base.bytes} bytes`, {
      field: "base",
      userMessage: t("errors.imageTooLarge", {
        model: manifest.displayName,
        size: formatBytes(rules.maxBytes),
      }),
    });
  }
}

/**
 * A native mask edit's base, checked against the model's own rules (capabilities.maskEdit) now, so
 * a base it refuses costs nothing: its pixels, its shorter side, its shape and, when the model
 * needs it, no transparency. Nothing to check when the edit won't send the mask (no mask, marks
 * steer it, or the model edits the whole image).
 */
export async function requireMaskEditInput(
  deps: MaskDeps,
  manifest: ModelManifest,
  req: Pick<GenerateRequest, "op" | "mask" | "marks">,
  base: AssetRow,
): Promise<void> {
  const rules = manifest.capabilities.maskEdit;
  const op = adapterOpFor(req.op, {
    hasMask: Boolean(req.mask),
    canInpaint: manifest.capabilities.ops.inpaint,
    hasMarks: Boolean(req.marks?.length),
  });
  if (!rules || op !== "inpaint") return;
  const model = manifest.displayName;
  const { width, height } = base;
  const refuse = (message: string, userMessage: string) =>
    new ApiFailure(400, "bad_request", message, { field: "base", userMessage });
  if (width * height > rules.maxPixels) {
    const side = Math.floor(Math.sqrt(rules.maxPixels));
    throw refuse(
      `${width}x${height} is over ${rules.maxPixels} pixels`,
      t("errors.maskEditTooBig", {
        model,
        maxWidth: String(side),
        maxHeight: String(side),
        ...px(width, height),
      }),
    );
  }
  if (Math.min(width, height) < rules.minSide) {
    throw refuse(
      `${width}x${height} is under ${rules.minSide} on a side`,
      t("errors.maskEditTooSmall", { model, min: String(rules.minSide), ...px(width, height) }),
    );
  }
  if (Math.max(width, height) / Math.max(1, Math.min(width, height)) > rules.maxRatio) {
    throw refuse(
      `${width}x${height} is over ${rules.maxRatio}:1`,
      t("errors.maskEditShape", { model, ratio: rules.maxRatio }),
    );
  }
  if (rules.opaque && base.mime !== "image/jpeg" && !(await isOpaque(deps.ingest.fileOf(base.path)))) {
    throw refuse(`${base.id} has transparency`, t("errors.maskEditTransparent", { model }));
  }
}

/** Sizes as written on the design ("4096 × 5464"), not grouped like counts. */
const px = (width: number, height: number) => ({ width: String(width), height: String(height) });

/** Whether an image has no see-through pixels. Without sharp it's taken as opaque: the model decides. */
async function isOpaque(file: string): Promise<boolean> {
  try {
    const sharp = await loadSharp();
    return (await sharp(file).stats()).isOpaque;
  } catch {
    return true;
  }
}

/**
 * An upscale's image, checked against the model's upscale rules (capabilities.upscale) now: each
 * side within range, not too many pixels, not too long and thin.
 */
export function requireUpscaleInput(manifest: ModelManifest, base: AssetRow): void {
  const rules = manifest.capabilities.upscale;
  if (!rules) {
    throw new ApiFailure(400, "bad_request", `${manifest.displayName} doesn't upscale`, {
      field: "model",
      userMessage: t("errors.capability_unsupported.reason"),
    });
  }
  const { width, height } = base;
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (
    short < rules.minSide ||
    long > rules.maxSide ||
    width * height > rules.maxPixels ||
    long / Math.max(1, short) > rules.maxRatio
  ) {
    throw new ApiFailure(400, "bad_request", `${width}x${height} can't be upscaled`, {
      field: "base",
      userMessage: t("errors.upscaleSize", {
        model: manifest.displayName,
        min: String(rules.minSide),
        max: String(rules.maxSide),
        ratio: rules.maxRatio,
        ...px(width, height),
      }),
    });
  }
}

/**
 * Refuses an image the request sends in that's larger than the model takes, now rather than once
 * the run is sent. An edit's composite can come out larger than an upload may be, so an edited
 * image isn't always small enough to go back to every model.
 */
export function checkInputBytes(
  db: Db,
  manifest: ModelManifest,
  req: Pick<GenerateRequest, "op" | "base" | "references">,
): void {
  const limit = manifest.capabilities.references.maxBytes;
  // 0 is a model that takes no references, which normalize explains better.
  if (!limit) return;
  const base = req.op !== "generate" && req.base ? [req.base.assetId] : [];
  const refs = (req.references ?? []).map((r) => r.assetId);
  const rows = new Map(getAssets(db, [...base, ...refs]).map((a) => [a.id, a]));
  const size = formatBytes(limit);
  for (const id of base) {
    const bytes = rows.get(id)?.bytes ?? 0;
    if (bytes > limit) {
      throw new ApiFailure(413, "payload_too_large", `The base ${id} is ${bytes} bytes`, {
        field: "base",
        userMessage: t("errors.imageTooLarge", { model: manifest.displayName, size }),
      });
    }
  }
  for (const id of refs) {
    const bytes = rows.get(id)?.bytes ?? 0;
    if (bytes > limit) {
      throw new ApiFailure(413, "payload_too_large", `Reference ${id} is ${bytes} bytes`, {
        field: "references",
        userMessage: t("errors.referenceTooLarge", { size }),
      });
    }
  }
}

/**
 * A saved mask only says what an edit changes. Sent as a reference or a video frame it would be
 * billed as an image and show the model nothing but black and transparency, so it's refused.
 */
export function refuseMaskInputs(db: Db, req: Pick<GenerateRequest, "references" | "video">): void {
  const inputs = [
    ...(req.references ?? []).map((r) => ({ id: r.assetId, field: "references" })),
    ...(req.video?.startFrame ? [{ id: req.video.startFrame.assetId, field: "video.startFrame" }] : []),
    ...(req.video?.endFrame ? [{ id: req.video.endFrame.assetId, field: "video.endFrame" }] : []),
  ];
  for (const { id, field } of inputs) {
    if (getAsset(db, id, { includeDeleted: true })?.kind !== "mask") continue;
    throw new ApiFailure(400, "bad_request", `${id} is a mask, not an image`, {
      field,
      userMessage: t("masks.maskAsImage"),
    });
  }
}

interface Sizable {
  op: Op;
  size?: SizeSpec;
  resolution?: ResolutionTier;
  mask?: unknown;
  marks?: readonly unknown[] | undefined;
}

/**
 * An edit that leaves its size open (none, or "auto") asks for the base's shape, so the result
 * lines up with the base and its mask. A masked edit with no tier also asks for the one that
 * covers the base, so the area it changes keeps its detail when it's laid back over the base. An
 * edit without a mask has nothing laid back, so it keeps the tier asked for or the model's own, as
 * any run would. A size the request chose stays, and so does everything outside edits.
 */
export function withEditSize<T extends Sizable>(manifest: ModelManifest, req: T, base?: PixelSize): T {
  if (!base || (req.size && req.size.kind !== "auto")) return req;
  const op = adapterOpFor(req.op, {
    hasMask: Boolean(req.mask),
    canInpaint: manifest.capabilities.ops.inpaint,
    hasMarks: Boolean(req.marks?.length),
  });
  if (op !== "edit" && op !== "inpaint") return req;
  const tier = req.resolution ?? (req.mask ? undefined : manifest.capabilities.resolution?.default);
  const fit = editSizeFor(manifest, base, tier);
  return { ...req, size: fit.size, ...(fit.resolution && { resolution: fit.resolution }) };
}

/**
 * A masked edit laid back over its base must come back in the base's shape: a square result
 * stretched over a wide photo wouldn't line up with its mask. A chosen size of another shape is
 * refused; one left open asks for the base's own. With the composite off the result is kept as it
 * comes, so any shape goes.
 */
export function requireBaseShape(
  manifest: ModelManifest,
  req: Pick<GenerateRequest, "size" | "resolution" | "mask" | "marks">,
  base: PixelSize,
): void {
  if (!req.mask || !req.size) return;
  const marks = Boolean(req.marks?.length);
  // A model that takes the mask itself may leave Keep the rest off unless asked (maskEdit.keepRest).
  const keepRest =
    manifest.capabilities.ops.inpaint && !marks ? manifest.capabilities.maskEdit?.keepRest : undefined;
  if (!compositeSettingsOf(req.mask, { marks, keepRest }).composite) return;
  const asked = shapeOf(req.size);
  if (asked === undefined) return;
  // The base's own shape, or the nearest the model takes, which is what an open size would ask.
  const fitted = shapeOf(editSizeFor(manifest, base, req.resolution).size);
  const near = (shape: number | undefined) =>
    shape !== undefined && Math.abs(Math.log(asked / shape)) <= SAME_SHAPE;
  if (near(base.width / base.height) || near(fitted)) return;
  throw new ApiFailure(400, "bad_request", "A masked edit's size must have its base's shape", {
    field: "size",
    userMessage: t("masks.otherShape"),
  });
}

// Within 2%, so a size snapped to a model's grid (1080 to 1088) still counts as the same shape.
const SAME_SHAPE = 0.02;

/**
 * Pixel sizes of the images a request sends in, its base and then its references, for pricing.
 * Undefined when any of them isn't in the library, so they're priced as any size could be.
 */
export function inputImageSizes(
  db: Db,
  req: { base?: Pick<ReferenceInput, "assetId">; references?: Pick<ReferenceInput, "assetId">[] },
): PixelSize[] | undefined {
  const ids = [...(req.base ? [req.base.assetId] : []), ...(req.references ?? []).map((r) => r.assetId)];
  const sizes = new Map(getAssets(db, ids).map((a) => [a.id, { width: a.width, height: a.height }]));
  const known = ids.flatMap((id) => sizes.get(id) ?? []);
  return known.length === ids.length ? known : undefined;
}
