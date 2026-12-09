import type { AssetListItem, ModelListItem } from "@openfield/core";
import { useQuery } from "@tanstack/react-query";
import { rawFetch } from "../../api/raw";
import { type MaskEditBlock, maskEditBlock } from "./plan";

// Whether an image has see-through pixels, for a model that can't change painted areas on one
// (maskEdit.opaque). Read off the image itself once per image, only when it could matter: a JPEG
// never has any, and the size rules are checked first.

type SeeThroughItem = Pick<AssetListItem, "id" | "fileUrl" | "mime" | "width" | "height">;

async function readSeeThrough(fileUrl: string): Promise<boolean> {
  const res = await rawFetch(fileUrl);
  if (!res.ok) return false;
  const bitmap = await createImageBitmap(await res.blob());
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) return false;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
    return false;
  } finally {
    bitmap.close();
  }
}

/** Undefined until it's read; unread, the server still says so when the run is asked for. */
export function useSeeThrough(item: SeeThroughItem, enabled: boolean): boolean | undefined {
  const jpeg = item.mime === "image/jpeg" || item.mime === "image/jpg";
  return useQuery({
    queryKey: ["see-through", item.id],
    queryFn: () => readSeeThrough(item.fileUrl).catch(() => false),
    enabled: enabled && !jpeg,
    staleTime: Number.POSITIVE_INFINITY,
  }).data;
}

/**
 * Why Paint area can't run on this image with the picked model, or null (Image too large,
 * LoTKArL864). Sketch & point sends no mask to change, so it's never held back.
 */
export function useMaskEditBlock(
  item: SeeThroughItem,
  model: ModelListItem | undefined,
  sketch: boolean,
): MaskEditBlock | null {
  const rules = !sketch && model?.capabilities.ops.inpaint ? model.capabilities.maskEdit : undefined;
  const sized = rules ? maskEditBlock(model, item) : null;
  const seeThrough = useSeeThrough(item, !!rules?.opaque && !sized);
  return sized ?? (seeThrough ? maskEditBlock(model, item, true) : null);
}
