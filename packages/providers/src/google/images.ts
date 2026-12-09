import { formatBytes, type ModelManifest, type NormalizedRequest, t } from "@openfield/core";
import { type CallContext, ProviderError, type StoredAsset } from "../types";
import type { InlineImage } from "./map-request";
import { promptWithMarks } from "./marks";

/** The words and images a generation or an edit sends, with any marks drawn on and named. */
export interface Inputs {
  /** The prompt with the marks written in, when there are marks; else the request's own. */
  prompt: string;
  images: InlineImage[];
}

export const toInline = (asset: Pick<StoredAsset, "mimeType" | "bytes">): InlineImage => ({
  mimeType: asset.mimeType,
  data: Buffer.from(asset.bytes).toString("base64"),
});

/**
 * The edit base first, then references, read from the asset store and checked against the manifest.
 * On a model that reads marks, each image a mark is on is sent with the marks drawn on it, numbered
 * as the prompt names them (marks.ts).
 */
export async function readInputs(
  manifest: ModelManifest,
  req: NormalizedRequest,
  ctx: CallContext,
): Promise<Inputs> {
  if (req.op === "edit" && !req.base) {
    throw new ProviderError("invalid_request", {
      field: "base",
      message: "An edit needs an image to start from",
    });
  }
  const ids = [
    ...(req.op === "edit" && req.base ? [req.base.assetId] : []),
    ...(req.references ?? []).map((r) => r.assetId),
  ];
  const assets: StoredAsset[] = [];
  for (const id of ids) assets.push(checkInput(manifest, await readAsset(ctx, id)));

  const marks = manifest.capabilities.marks ? req.marks : undefined;
  const { prompt, drawings } = promptWithMarks(req.promptAfterPreset, marks, {
    editWithReferences: req.op === "edit" && (req.references?.length ?? 0) > 0,
  });
  for (const [image, list] of drawings) {
    const at = image - 1;
    if (!assets[at]) continue;
    if (!ctx.assets.drawMarks) {
      throw new ProviderError("provider_error", {
        field: "marks",
        message: "Marks can't be drawn in this context",
      });
    }
    assets[at] = await ctx.assets.drawMarks(assets[at]!.assetId, list);
  }
  return { prompt, images: assets.map(toInline) };
}

/** The edit base first, then references, as inline images. */
export async function inlineImages(
  manifest: ModelManifest,
  req: NormalizedRequest,
  ctx: CallContext,
): Promise<InlineImage[]> {
  return (await readInputs(manifest, req, ctx)).images;
}

/** One image from the asset store, as a ProviderError a person can read when it can't be. */
export async function readAsset(ctx: CallContext, id: string, field = "references"): Promise<StoredAsset> {
  return ctx.assets.read(id).catch((err: unknown) => {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError("invalid_request", { field, message: `Couldn't read asset ${id}`, cause: err });
  });
}

/** An image the model can read, within its size limit. */
export function checkInput(manifest: ModelManifest, asset: StoredAsset, field = "references"): StoredAsset {
  const refs = manifest.capabilities.references;
  if (!refs.mimeTypes.includes(asset.mimeType)) {
    throw new ProviderError("invalid_request", {
      field,
      message: `${manifest.displayName} can't read ${asset.mimeType} images`,
    });
  }
  if (asset.bytes.byteLength > refs.maxBytes) {
    throw new ProviderError("payload_too_large", {
      field,
      message: `Image ${asset.assetId} is ${asset.bytes.byteLength} bytes`,
      userMessage: t("errors.referenceTooLarge", { size: formatBytes(refs.maxBytes) }),
    });
  }
  return asset;
}
