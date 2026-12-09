// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type ModelListItem, setFormatLocale } from "@openfield/core";
import type { CanvasDocument, CanvasNode } from "@openfield/core/canvas";
import { estimate } from "@openfield/providers/manifest";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import { followImageSizes } from "../src/canvas/editor/image-sizes";
import { exactSize, rememberImageSize } from "../src/canvas/nodes/generate/card-media";
import { upscalePrice } from "../src/canvas/nodes/upscale/price";
import { createCanvasStore, emptyDocument } from "../src/canvas/store";

beforeAll(() => setFormatLocale("en-US"));

// The canvas Upscale node's price box (design skTEoWuBgt): a row per step from the estimate's own
// breakdown, a total when there are two, and the size it comes out at.

const manifest = GOOGLE_MODELS.find((m) => m.key === "google:gemini-nano-banana-3");
if (!manifest) throw new Error("no Nano Banana 3");
const nb3: ModelListItem = { ...manifest, ready: true, enabled: true };
const priced = (to: "2K" | "4K" | "8K", width: number, height: number) =>
  estimate(nb3, {
    op: "upscale",
    batch: 1,
    resolution: to,
    inputImageSizes: [{ width, height }],
    speed: "standard",
  });

describe("the Upscale node's price", () => {
  test("8K from a 1K image: 2K first, then 8K, and the total", () => {
    const price = upscalePrice(nb3, "8K", [{ width: 1152, height: 1536 }], priced("8K", 1152, 1536));
    expect(price?.rows).toEqual([
      { label: "To 2K first", value: "$0.05" },
      { label: "Then to 8K", value: "$0.34" },
      { label: "Total", value: "~$0.39" },
    ]);
    expect(price?.note).toContain("1152 × 1536");
    expect(price?.note).toContain("two steps");
    expect(JSON.stringify(price)).not.toContain(String.fromCharCode(0x2014));
  });

  test("one step is one row", () => {
    const price = upscalePrice(nb3, "4K", [{ width: 1152, height: 1536 }], priced("4K", 1152, 1536));
    expect(price?.rows).toHaveLength(1);
    expect(price?.note).not.toContain("two steps");
  });

  test("nothing to show without an estimate", () => {
    expect(upscalePrice(nb3, "2K", [], null)).toBeNull();
  });

  test("several images: one row for them all, then each one's sizes", () => {
    const images = [
      { width: 1024, height: 1024 },
      { width: 3000, height: 4000 },
    ];
    const total = priced("8K", 1024, 1024);
    const price = upscalePrice(nb3, "8K", images, total);
    expect(price?.rows).toEqual([{ label: "To 8K, 2 images", value: expect.stringMatching(/^~?\$/) }]);
    // Pixels as they're written, never grouped like a count.
    expect(price?.note).toContain("3000 × 4000 to ");
    expect(price?.note).not.toContain("3,000");
    expect(price?.note).toContain("1024 × 1024 to ");
    // One small image: said as one.
    expect(price?.note).toContain("8K needs a 2K image, so the smaller one runs in two steps.");
    const two = upscalePrice(nb3, "8K", [...images, { width: 1024, height: 768 }], total);
    expect(two?.note).toContain("8K needs a 2K image, so the smaller ones run in two steps.");
    // Too many to list: the steps are still said, counted the same way.
    const many = upscalePrice(nb3, "8K", [images[0]!, images[1]!, images[1]!, images[1]!, images[1]!], total);
    expect(many?.note).toBe("8K needs a 2K image, so the smaller one runs in two steps.");
  });

  test("several images whose sizes aren't known yet list none", () => {
    const price = upscalePrice(
      nb3,
      "4K",
      [{ width: 1024, height: 1024 }, undefined],
      priced("4K", 1024, 1024),
    );
    expect(price?.rows[0]?.label).toBe("To 4K, 2 images");
    expect(price?.note).toBeNull();
  });
});

describe("image sizes on an open canvas", () => {
  const CANVAS_ID = "01K6BQ8000000000000000CNVS";
  const PICKED = "01K6BQ80000000000000P1CK01";
  const KNOWN = "01K6BQ80000000000000KN0WN1";
  const upload = (id: string, assetIds: string[]): CanvasNode => ({
    id,
    type: "image.upload",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    size: { w: 280, h: 280 },
    parentId: null,
    collapsed: false,
    title: null,
    params: { assetIds },
    presetLocks: [],
    result: null,
  });

  test("an image that arrives without its size gets it, once, and a thumbnail's never stands in", async () => {
    const at = "2026-12-09T10:00:00.000Z";
    const graph: CanvasDocument = { ...emptyDocument(CANVAS_ID, "Sizes", at), nodes: [upload("a", [KNOWN])] };
    const store = createCanvasStore({ id: CANVAS_ID, name: "Sizes", graph, graphVersion: 1, updatedAt: at });
    rememberImageSize(KNOWN, 800, 600);
    // A thumbnail's rounded size first, as a card's image loading would leave it.
    rememberImageSize(PICKED, 270, 360, { approx: true });
    const asked: string[] = [];
    const stop = followImageSizes(store, async (id) => {
      asked.push(id);
      return { width: 4096, height: 5464 };
    });
    expect(exactSize(PICKED)).toBeUndefined();
    // Pasted in, or put there by an agent: nothing came with it.
    store.getState().actions.apply([{ op: "addNode", node: upload("b", [PICKED]) }]);
    store.getState().actions.apply([{ op: "setParams", id: "b", patch: { assetIds: [PICKED] } }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(asked).toEqual([PICKED]);
    expect(exactSize(PICKED)).toEqual({ width: 4096, height: 5464 });
    stop();
  });
});
