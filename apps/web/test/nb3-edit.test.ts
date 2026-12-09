// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type ModelListItem, maskEditProblem, setFormatLocale } from "@openfield/core";
import { editedSize, estimate, estimateRun, resolveValues } from "@openfield/providers/manifest";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import { maskEditBlock, pickEditModel } from "../src/detail/edit/plan";
import { paintKeepsRest } from "../src/detail/edit/session";
import { frozenSettings } from "../src/detail/format";
import { tightCost } from "../src/lib/cost";
import { banana, flareEdit } from "./fixtures";

beforeAll(() => setFormatLocale("en-US"));

// Nano Banana 3's Paint area: the image checked against its own mask rules, Keep the rest off until
// asked, and Sketch & point priced as the server prices a run with marks.

const ready = (key: string): ModelListItem => {
  const manifest = GOOGLE_MODELS.find((m) => m.key === key);
  if (!manifest) throw new Error(`no ${key}`);
  return { ...manifest, ready: true, enabled: true };
};
const nb3 = ready("google:gemini-nano-banana-3");
const nb21 = ready("google:gemini-nano-banana-2.1");

describe("an image Nano Banana 3 can't change painted areas on", () => {
  test("too big says so as designed, with Sketch & point", () => {
    expect(maskEditBlock(nb3, { width: 4096, height: 5464 })).toEqual({
      problem: "tooBig",
      title: "Too big for Nano Banana 3",
      body: "It changes painted areas on images up to about 4 megapixels, like 2048 × 2048. This one is 4096 × 5464. Choose another model, or point at the change with Sketch & point.",
      size: "This image is 4096 × 5464.",
    });
  });

  test("too small, too long and thin, and see-through", () => {
    expect(maskEditBlock(nb3, { width: 400, height: 600 })?.problem).toBe("tooSmall");
    expect(maskEditBlock(nb3, { width: 600, height: 5400 })?.problem).toBe("shape");
    expect(maskEditBlock(nb3, { width: 1024, height: 1024 }, true)?.title).toBe("See-through parts");
  });

  test("an image it takes, or a model without such rules, isn't held back", () => {
    expect(maskEditBlock(nb3, { width: 2048, height: 2048 })).toBeNull();
    expect(maskEditBlock(nb21, { width: 4096, height: 5464 })).toBeNull();
    expect(maskEditBlock(banana, { width: 4096, height: 5464 })).toBeNull();
  });

  test("the server and the Edit tab read the same rules", () => {
    const rules = nb3.capabilities.maskEdit;
    if (!rules) throw new Error("no maskEdit");
    expect(maskEditProblem(rules, { width: 2048, height: 2048 })).toBeNull();
    expect(maskEditProblem(rules, { width: 2049, height: 2048 })).toBe("tooBig");
  });
});

describe("Keep the rest on Paint area", () => {
  test("starts off on Nano Banana 3 and on elsewhere, then follows the switch", () => {
    const fresh = { composite: true, compositeAsked: false };
    expect(paintKeepsRest(fresh, nb3.capabilities)).toBe(false);
    expect(paintKeepsRest(fresh, banana.capabilities)).toBe(true);
    expect(paintKeepsRest({ composite: true, compositeAsked: true }, nb3.capabilities)).toBe(true);
    expect(paintKeepsRest({ composite: false, compositeAsked: true }, banana.capabilities)).toBe(false);
  });
});

describe("prices", () => {
  const base = { assetId: "01K0000000000000000000000B", width: 1024, height: 1024 };
  const resolved = resolveValues(nb3.capabilities, {}, 1);

  test("Paint area is a mask edit; Sketch & point keeping the rest is a plain edit", () => {
    const painted = estimateRun(nb3, resolved, "", "standard", { edit: { base, masked: true } });
    const sketched = estimateRun(nb3, resolved, "", "standard", {
      edit: { base, masked: true, sketch: true },
    });
    const plain = estimateRun(nb3, resolved, "", "standard", { edit: { base, masked: false, sketch: true } });
    expect(sketched).toEqual(plain);
    expect(painted.basis).not.toEqual(sketched.basis);
  });

  test("Paint area is priced at the image's own size, whatever Resolution says, and keeps that size", () => {
    const at = (r: Record<string, unknown>, size = base) =>
      tightCost(
        estimateRun(nb3, resolveValues(nb3.capabilities, r, 1), "", "standard", {
          edit: { base: size, masked: true },
        }),
      );
    expect(at({})).toBe("~$0.041–0.046");
    expect(at({ resolution: "4K" })).toBe("~$0.041–0.046");
    expect(at({}, { ...base, width: 1152, height: 1536 })).toBe("~$0.058–0.063");
    expect(
      editedSize(nb3, resolveValues(nb3.capabilities, { resolution: "4K" }, 1), {
        base,
        masked: true,
        composite: false,
      }),
    ).toEqual({
      width: 1024,
      height: 1024,
    });
  });

  test("Recreate prices an SVG or a transparent run as it sends it again", () => {
    const frozen = frozenSettings({
      providerOptions: { fileType: "svg" },
      background: "transparent",
      resolution: "1K",
    });
    expect(frozen.providerOptions).toEqual({ fileType: "svg" });
    expect(frozen.background).toBe("transparent");
    const svg = estimate(nb3, {
      batch: 1,
      op: "generate",
      resolution: "1K",
      providerOptions: { fileType: "svg" },
    });
    expect(tightCost(svg)).toBe("~$0.13–0.19");
    expect(frozenSettings({ providerOptions: {} }).providerOptions).toBeUndefined();
  });
});

describe("the model an edit starts on", () => {
  const both = [nb3, { ...flareEdit, ready: true }];

  test("Nano Banana 3 when it takes the image, the next mask model when it doesn't", () => {
    expect(pickEditModel(both, null, null, undefined, { width: 1024, height: 1024 })?.key).toBe(nb3.key);
    expect(pickEditModel(both, null, null, undefined, { width: 320, height: 240 })?.key).toBe(flareEdit.key);
    expect(pickEditModel(both, null, nb3.key, undefined, { width: 4096, height: 5464 })?.key).toBe(
      flareEdit.key,
    );
  });

  test("it stays, saying why, when no other model takes a mask, and a model picked stays picked", () => {
    expect(pickEditModel([nb3, nb21], null, null, undefined, { width: 320, height: 240 })?.key).toBe(nb3.key);
    expect(pickEditModel(both, nb3.key, null, undefined, { width: 320, height: 240 })?.key).toBe(nb3.key);
  });
});
