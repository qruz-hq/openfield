// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type Asset, type ModelListItem, setFormatLocale } from "@openfield/core";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import { choiceSubtitle, upscaleChoices, upscaledInfo, upscaleModel } from "../src/detail/upscale";
import { banana } from "./fixtures";

beforeAll(() => setFormatLocale("en-US"));

const ready = (key: string, isReady = true): ModelListItem => {
  const manifest = GOOGLE_MODELS.find((m) => m.key === key);
  if (!manifest) throw new Error(`no ${key}`);
  return { ...manifest, ready: isReady, enabled: true };
};
const nb3 = ready("google:gemini-nano-banana-3");

describe("Upscale", () => {
  test("only a model that upscales, with its key", () => {
    expect(upscaleModel([banana, nb3])?.key).toBe(nb3.key);
    expect(upscaleModel([banana, ready("google:gemini-nano-banana-3", false)])).toBeUndefined();
    expect(upscaleModel([ready("google:gemini-nano-banana-2.1")])).toBeUndefined();
  });

  test("every tier for a small image, 8K in two steps, each priced from the estimate", () => {
    const choices = upscaleChoices(nb3, { width: 1152, height: 1536 });
    expect(choices.map((c) => c.tier)).toEqual(["2K", "4K", "8K"]);
    const eight = choices[2];
    expect(eight?.via).toBe("2K");
    expect(eight && choiceSubtitle(eight)).toMatch(/^\d+ × \d+, in two steps$/);
    expect(eight?.estimate.breakdown?.filter((part) => part.part === "step")).toHaveLength(2);
    expect(choices.every((c) => c.price?.startsWith("~$"))).toBe(true);
    // What the server prices it at: 4K in one step, 8K as 2K and then 8K.
    expect(choices[1]?.estimate.max).toBeCloseTo(0.1134, 4);
    expect(eight?.estimate.max).toBeCloseTo(0.3906, 4);
    expect(upscaleChoices(nb3, { width: 1024, height: 1024 })[0]?.estimate.max).toBeCloseTo(0.0504, 4);
  });

  test("no tier the image is already as large as, and none for an image it won't take", () => {
    expect(upscaleChoices(nb3, { width: 4096, height: 5464 }).map((c) => c.tier)).toEqual(["8K"]);
    expect(upscaleChoices(nb3, { width: 7008, height: 9344 })).toEqual([]);
    expect(upscaleChoices(nb3, { width: 100, height: 2000 })).toEqual([]);
  });

  test("an upscaled image says where it came from", () => {
    const asset = {
      op: "upscale",
      opParams: { upscale: { to: "8K", via: "2K", from: { width: 1152, height: 1536 } } },
    } as Pick<Asset, "op" | "opParams">;
    expect(
      upscaledInfo(asset, { title: "White vases, red berries" }, "Nano Banana 3", "Nano Banana 3"),
    ).toEqual({
      to: "8K",
      via: "2K",
      note: "Upscaled from White vases, red berries (1152 × 1536) in two steps, to 2K and then 8K.",
      title: "White vases, red berries · 8K",
      madeWith: "Nano Banana 3 · Upscale",
    });
    expect(upscaledInfo({ op: "edit", opParams: null }, null, "x", "y")).toBeNull();
  });
});
