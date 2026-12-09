import type { DocSlice } from "@openfield/canvas/store/ops";
import { ownAssetIds } from "@openfield/canvas/store/refs";
import { api, call } from "../../api/client";
import { exactSize, rememberImageSize } from "../nodes/generate/card-media";
import type { CanvasStore } from "../store/store";

// Exact sizes for images that land on an open canvas some way that doesn't bring theirs: pasted
// from another canvas, put there by an agent, restored from a version. Until one arrives, upscale
// and edit checks, prices and the size lines only have a thumbnail's rounded stand-in, so they wait.
// Opening the canvas (assetSizes), a run (job.output), the library picker and uploads record theirs
// as they happen; this catches the rest, once per image.

export type FetchImageSize = (assetId: string) => Promise<{ width: number; height: number } | null>;

const fetchImageSize: FetchImageSize = async (id) => {
  const { asset } = await call(api.api.assets[":id"].$get({ param: { id } }));
  return { width: asset.width, height: asset.height };
};

/** Every image the document names: its nodes' own and their results. */
function imageIds(doc: DocSlice): Set<string> {
  const ids = new Set<string>();
  for (const id of doc.order) {
    for (const asset of ownAssetIds(doc.params[id] ?? {})) ids.add(asset);
    for (const asset of doc.results[id]?.assetIds ?? []) ids.add(asset);
  }
  return ids;
}

export function followImageSizes(store: CanvasStore, fetchSize: FetchImageSize = fetchImageSize): () => void {
  const asked = new Set<string>();
  const check = () => {
    const { doc, missingAssets } = store.getState();
    for (const id of imageIds(doc)) {
      if (asked.has(id) || missingAssets.has(id) || exactSize(id)) continue;
      asked.add(id);
      void fetchSize(id)
        .then((size) => {
          if (size) rememberImageSize(id, size.width, size.height);
        })
        // Gone from the library: the canvas already shows it missing.
        .catch(() => {});
    }
  };
  check();
  return store.subscribe((next, prev) => {
    if (next.doc.params !== prev.doc.params || next.doc.results !== prev.doc.results) check();
  });
}
