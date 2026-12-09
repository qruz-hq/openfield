// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type ModelListItem, setFormatLocale } from "@openfield/core";
import { estimate } from "@openfield/providers/manifest";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import { upscalePrice } from "../src/canvas/nodes/upscale/price";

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
    const price = upscalePrice(nb3, "8K", { width: 1152, height: 1536 }, priced("8K", 1152, 1536));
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
    const price = upscalePrice(nb3, "4K", { width: 1152, height: 1536 }, priced("4K", 1152, 1536));
    expect(price?.rows).toHaveLength(1);
    expect(price?.note).not.toContain("two steps");
  });

  test("nothing to show without an estimate", () => {
    expect(upscalePrice(nb3, "2K", undefined, null)).toBeNull();
  });
});
