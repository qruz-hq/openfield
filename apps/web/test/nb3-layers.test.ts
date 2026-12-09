// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type ModelListItem, setFormatLocale } from "@openfield/core";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import { pricingOf } from "../src/detail/layers/stack";
import { tightCost } from "../src/lib/cost";

beforeAll(() => setFormatLocale("en-US"));

const ready = (key: string): ModelListItem => {
  const manifest = GOOGLE_MODELS.find((m) => m.key === key);
  if (!manifest) throw new Error(`no ${key}`);
  return { ...manifest, ready: true, enabled: true };
};

describe("Nano Banana 3's layer price box", () => {
  test("each layer, what thinking and the image add, and the split for the count asked", () => {
    const nb3 = ready("google:gemini-nano-banana-3");
    const pricing = pricingOf(nb3, { id: "01K0000000000000000000000C", width: 576, height: 768 }, "auto", 4);
    if (!pricing?.counted) throw new Error("not counted");
    const { counted, estimate } = pricing;
    expect(counted.count).toBe(4);
    expect(counted.total).toBe(tightCost(estimate) ?? "");
    const images = estimate.breakdown?.find((part) => part.part === "images");
    expect(images?.count).toBeGreaterThan(0);
    // The layer rate leaves thinking out, so it's a plain per-image price.
    expect(counted.each).toBe(`$${((images?.max ?? 0) / (images?.count ?? 1)).toFixed(4)}`);
    expect(counted.extra).not.toBeNull();
    // The server's price for 4 layers at 1K.
    expect(counted.total).toBe("~$0.18–0.32");
  });
});
