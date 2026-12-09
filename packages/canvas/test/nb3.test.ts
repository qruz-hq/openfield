// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { describe, expect, test } from "bun:test";
import type { ModelListItem } from "@openfield/core";
import { estimate } from "@openfield/providers/manifest";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../providers/src/google/models";
import { compileRun } from "../src/engine/compile";
import { buildEngineContext } from "../src/engine/context-base";
import { evaluateGraph } from "../src/engine/evaluate";
import { planFingerprints, resolveFingerprints } from "../src/engine/fingerprint";
import type { EngineContext } from "../src/engine/types";
import { editModelKeyOf, editSpec, keepsRest } from "../src/nodes/edit/spec";
import { generateExtras } from "../src/nodes/generate/spec";
import { specRegistry } from "../src/nodes/specs";
import { upscaleSpec } from "../src/nodes/upscale/spec";
import type { DocSlice } from "../src/store/ops";
import { banana, docOf, edge, node } from "./fixtures";

// Nano Banana 3 on the canvas: the Upscale node, an Edit node's default model following the image
// it gets, and a Generate node's Advanced settings sent as the composer sends them.

const ready = (key: string): ModelListItem => {
  const manifest = GOOGLE_MODELS.find((m) => m.key === key);
  if (!manifest) throw new Error(`no ${key}`);
  return { ...manifest, ready: true, enabled: true };
};
const nb3 = ready("google:gemini-nano-banana-3");
/** Another model that takes a mask, with no size rules of its own (as GPT Image). */
const painter: ModelListItem = {
  ...banana,
  key: "openai:painter",
  providerId: "openai",
  modelId: "painter",
  displayName: "Painter",
  capabilities: { ...banana.capabilities, ops: { ...banana.capabilities.ops, inpaint: true } },
};

const BASE = "01K6BQ80000000000000BASE01";
const MASK = "01K6BQ80000000000000MASK01";

const contextWith = (models: ModelListItem[], size: { width: number; height: number }): EngineContext => ({
  ...buildEngineContext(models, { defaultModel: nb3.key, defaultBatch: 1, defaultAspect: null }, undefined),
  imageSize: (id) => (id === BASE ? size : undefined),
});

async function plan(doc: DocSlice, ctx: EngineContext) {
  const fingerprints = await resolveFingerprints(planFingerprints(doc, specRegistry, ctx), new Map());
  const out = compileRun({
    doc,
    registry: specRegistry,
    ctx,
    fingerprints,
    request: { scope: "all", nodeIds: [] },
  });
  if (out.kind !== "plan") throw new Error(out.kind);
  return out;
}

async function evaluate(doc: DocSlice, ctx: EngineContext) {
  const fingerprints = await resolveFingerprints(planFingerprints(doc, specRegistry, ctx), new Map());
  return evaluateGraph({ doc, registry: specRegistry, ctx, fingerprints, runs: () => true }).nodes;
}

const upload = () => node("u", "image.upload", { params: { assetIds: [BASE] } });

describe("the Upscale node", () => {
  const upscaled = (params: Record<string, unknown> = {}) =>
    docOf(
      [upload(), node("x", "image.upscale", { params: { model: nb3.key, ...params } })],
      [edge("e1", "u", "images", "x", "image")],
    );

  test("is in the menu only when a model can upscale", () => {
    const ctx = contextWith([nb3], { width: 1024, height: 1024 });
    expect(upscaleSpec.listed?.(ctx) ?? true).toBe(true);
    const none = contextWith([banana], { width: 1024, height: 1024 });
    expect(upscaleSpec.listed?.(none)).toBe(false);
  });

  test("asks for the image first, then sends it to the tier with no words", async () => {
    const ctx = contextWith([nb3], { width: 1152, height: 1536 });
    const alone = await plan(docOf([node("x", "image.upscale", { params: { model: nb3.key } })]), ctx);
    expect(alone.blocked.x).toMatchObject({ kind: "missing_input", port: "image" });

    const out = await plan(upscaled({ to: "4K" }), ctx);
    expect(out.blocked).toEqual({});
    expect(out.items[0]!.item.calls[0]).toMatchObject({
      op: "upscale",
      prompt: "",
      resolution: "4K",
      batch: 1,
      model: nb3.key,
    });
  });

  test("8K from a small image is priced in two steps, 2K first", async () => {
    const ctx = contextWith([nb3], { width: 1152, height: 1536 });
    const x = (await evaluate(upscaled({ to: "8K" }), ctx)).get("x")!;
    const steps = x.compiled?.estimate.breakdown?.filter((p) => p.part === "step") ?? [];
    expect(steps.map((p) => p.tier)).toEqual(["2K", "8K"]);
    expect(x.compiled?.estimate).toEqual(
      estimate(nb3, {
        op: "upscale",
        batch: 1,
        resolution: "8K",
        inputImageSizes: [{ width: 1152, height: 1536 }],
        speed: "standard",
      }),
    );
  });

  test("an image already that large says so instead of running", async () => {
    const ctx = contextWith([nb3], { width: 4096, height: 3072 });
    const x = (await evaluate(upscaled({ to: "2K" }), ctx)).get("x")!;
    expect(x.blocker).toMatchObject({ kind: "upscale_input", problem: "large" });
    expect((x.blocker as { message: string }).message).not.toContain(String.fromCharCode(0x2014));
  });

  describe("with several images", () => {
    const BIG = "01K6BQ80000000000000B9G001";
    const TALL = "01K6BQ80000000000000TA0001";
    const sizes: Record<string, { width: number; height: number }> = {
      [BASE]: { width: 1024, height: 1024 },
      [BIG]: { width: 4096, height: 5464 },
      [TALL]: { width: 3000, height: 4000 },
    };
    const ctx: EngineContext = { ...contextWith([nb3], sizes[BASE]!), imageSize: (id) => sizes[id] };
    const of = (assetIds: string[], to: string) =>
      docOf(
        [
          node("u", "image.upload", { params: { assetIds } }),
          node("x", "image.upscale", { params: { model: nb3.key, to } }),
        ],
        [edge("e1", "u", "images", "x", "image")],
      );
    const messageOf = async (assetIds: string[], to: string) => {
      const x = (await evaluate(of(assetIds, to), ctx)).get("x")!;
      return (x.blocker as { message?: string } | null)?.message ?? null;
    };

    test("one already that large is named by its place in the list", async () => {
      expect(await messageOf([BASE, BIG], "2K")).toBe(
        "Image 2 of 2 is already 4096 × 5464. Pick a size above 2K.",
      );
    });

    test("several already that large are all named", async () => {
      expect(await messageOf([BIG, TALL, BASE], "2K")).toBe(
        "Images 1 and 2 of 3 are already 2K or larger. Pick a larger size.",
      );
      // 8K is above every one of them.
      expect(await messageOf([BIG, TALL, BASE], "8K")).toBeNull();
    });

    test("one the model can't take at all comes first, whatever the tier", async () => {
      const tiny = "01K6BQ80000000000000T9NY01";
      sizes[tiny] = { width: 1600, height: 100 };
      expect(await messageOf([BIG, tiny], "2K")).toMatch(/^Image 2 of 2: Nano Banana 3 upscales images from/);
    });

    test("each is priced at its own size", async () => {
      const x = (await evaluate(of([BASE, TALL], "8K"), ctx)).get("x")!;
      const one = (size: { width: number; height: number }) =>
        estimate(nb3, {
          op: "upscale",
          batch: 1,
          resolution: "8K",
          inputImageSizes: [size],
          speed: "standard",
        });
      // The 1K image goes through 2K first; the larger one doesn't.
      expect(x.compiled?.estimate.max).toBeCloseTo(one(sizes[BASE]!).max + one(sizes[TALL]!).max, 6);
      expect(one(sizes[BASE]!).max).toBeGreaterThan(one(sizes[TALL]!).max);
    });
  });

  test("a model that can't upscale is refused by name", async () => {
    const ctx = contextWith([nb3, banana], { width: 1024, height: 1024 });
    const x = (await evaluate(upscaled({ model: banana.key }), ctx)).get("x")!;
    expect(x.blocker?.kind).toBe("model_unavailable");
  });
});

describe("an Edit node with no model chosen", () => {
  const edited = (params: Record<string, unknown> = {}) =>
    docOf(
      [
        upload(),
        node("e", "image.edit", {
          params: { prompt: "Make the door red", maskAssetId: MASK, maskFor: BASE, ...params },
        }),
      ],
      [edge("e1", "u", "images", "e", "image")],
    );

  test("runs on Nano Banana 3 for an image it takes, with Keep the rest off", async () => {
    const ctx = contextWith([nb3, painter], { width: 1024, height: 1024 });
    const out = await plan(edited(), ctx);
    expect(out.items[0]!.item.calls[0]!.model).toBe(nb3.key);
    const p = editSpec.parseParams(edited().params.e!, ctx);
    expect(editModelKeyOf(p.model, ctx, { width: 1024, height: 1024 })).toBe(nb3.key);
    expect(keepsRest(p, nb3)).toBe(false);
    expect(keepsRest(p, painter)).toBe(true);
  });

  test("an oversized photo goes to the other model that takes a mask", async () => {
    const ctx = contextWith([nb3, painter], { width: 4096, height: 5464 });
    const out = await plan(edited(), ctx);
    expect(out.blocked).toEqual({});
    expect(out.items[0]!.item.calls[0]!.model).toBe(painter.key);
  });

  test("with no other, Nano Banana 3 stays and says why", async () => {
    const ctx = contextWith([nb3], { width: 4096, height: 5464 });
    const e = (await evaluate(edited(), ctx)).get("e")!;
    expect(e.blocker).toMatchObject({ kind: "mask_edit", model: nb3.key, problem: "tooBig" });
  });

  test("a model the person chose stays, even past its limits", async () => {
    const ctx = contextWith([nb3, painter], { width: 4096, height: 5464 });
    const e = (await evaluate(edited({ model: nb3.key }), ctx)).get("e")!;
    expect(e.blocker?.kind).toBe("mask_edit");
  });
});

describe("a Generate node's Advanced settings", () => {
  test("a layered SVG sends the file type and nothing that can't go with it", () => {
    // Search and thinking go: an SVG run always thinks hard (the adapter's own rule).
    expect(
      generateExtras(nb3, { providerOptions: { fileType: "svg", grounding: true, thinking: "minimal" } }),
    ).toEqual({ providerOptions: { fileType: "svg" } });
  });

  test("a transparent background goes as the request's background, the adapter making it a PNG", () => {
    expect(generateExtras(nb3, { providerOptions: {}, background: "transparent", output: "png" })).toEqual({
      background: "transparent",
    });
  });

  test("options another model doesn't list go as they are", () => {
    expect(generateExtras(banana, { providerOptions: { custom: 1 } })).toEqual({
      providerOptions: { custom: 1 },
    });
    expect(generateExtras(banana, { providerOptions: {} })).toEqual({});
  });

  const fingerprintsOf = async (options: Record<string, Record<string, unknown>>) => {
    const ctx = contextWith([nb3], { width: 1024, height: 1024 });
    const doc = docOf(
      Object.entries(options).map(([id, providerOptions]) =>
        node(id, "image.generate", { params: { prompt: "a poster", model: nb3.key, providerOptions } }),
      ),
    );
    return resolveFingerprints(planFingerprints(doc, specRegistry, ctx), new Map());
  };

  test("an SVG node hashes what it sends, so a thinking level left from before changes nothing", async () => {
    const fp = await fingerprintsOf({
      bare: { fileType: "svg" },
      medium: { fileType: "svg", thinking: "medium" },
      searched: { fileType: "svg", thinking: "minimal", grounding: true },
    });
    expect(fp.medium).toBe(fp.bare);
    expect(fp.searched).toBe(fp.bare);
  });

  test("any other node still hashes its own settings", async () => {
    const fp = await fingerprintsOf({ medium: { thinking: "medium" }, high: { thinking: "high" }, png: {} });
    expect(fp.medium).not.toBe(fp.high);
    expect(fp.medium).not.toBe(fp.png);
  });
});
