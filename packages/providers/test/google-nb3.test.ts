import { describe, expect, test } from "bun:test";
import { type NormalizedRequest, newId, upscaleSize, upscaleStep } from "@openfield/core";
import { createGoogleProvider } from "../src/google";
import generated from "../src/google/__fixtures__/nano-banana-3/generate.json";
import layers from "../src/google/__fixtures__/nano-banana-3/layers.json";
import maskEdit from "../src/google/__fixtures__/nano-banana-3/mask-edit.json";
import nb21Generated from "../src/google/__fixtures__/nano-banana-3/nb21-generate.json";
import sketch from "../src/google/__fixtures__/nano-banana-3/sketch.json";
import svgFixture from "../src/google/__fixtures__/nano-banana-3/svg.json";
import transparent from "../src/google/__fixtures__/nano-banana-3/transparent.json";
import upscaled from "../src/google/__fixtures__/nano-banana-3/upscale.json";
import {
  layersPrompt,
  toGeminiRequest,
  toLayersRequest,
  toMaskEditRequest,
  toUpscaleRequest,
} from "../src/google/map-request";
import {
  costOf,
  pickImages,
  pickSvg,
  type UsageMetadata,
  withoutImageData,
} from "../src/google/map-response";
import { promptWithMarks } from "../src/google/marks";
import { GOOGLE_MODELS } from "../src/google/models";
import { estimate } from "../src/manifest/estimate";
import { heavyCall, speedTimeouts } from "../src/manifest/speed";
import { createTestContext, MemoryAssetSink } from "../src/testing/context";
import { createFakeFetch } from "../src/testing/fake-fetch";
import { gradientPng, maskPng } from "../src/testing/png";

// Nano Banana 3 and 2.1 (§README "Nano Banana 3 and 2.1"): what each job sends, what the fake
// answers the way Google did live, and how each is priced.

const byId = (id: string) => GOOGLE_MODELS.find((m) => m.modelId === id)!;
const nb3 = byId("gemini-nano-banana-3");
const nb21 = byId("gemini-nano-banana-2.1");
const flash = byId("gemini-3.1-flash-image");

const call = (overrides: Partial<NormalizedRequest> = {}): NormalizedRequest => ({
  idempotencyKey: newId(),
  model: nb3.key,
  op: "generate",
  prompt: "A bicycle poster",
  promptAfterPreset: "A bicycle poster",
  size: { aspect: "1:1" },
  resolution: "1K",
  batch: 1,
  source: "api",
  jobId: newId(),
  jobSetId: newId(),
  batchIndex: 0,
  manifestVersion: "1",
  paramsHash: `sha256:${"a".repeat(64)}`,
  speed: "standard",
  speedRequested: "standard",
  providerSettings: {},
  ...overrides,
});

const image = { mimeType: "image/png", data: "AAAA" };

describe("the catalog", () => {
  test("Nano Banana 3 takes a mask, layers, upscale and transparency; 2.1 none of them", () => {
    expect(nb3.capabilities.ops).toMatchObject({ inpaint: true, upscale: true, decomposeLayers: true });
    expect(nb3.capabilities.transparency).toBe(true);
    expect(nb3.capabilities.maskEdit).toEqual({
      maxPixels: 2048 * 2048,
      minSide: 512,
      maxRatio: 8,
      opaque: true,
      keepRest: false,
    });
    expect(nb3.capabilities.resolution?.tiers).toEqual(["1K", "2K", "4K", "8K"]);
    expect(nb3.capabilities.layers).toMatchObject({
      maxLayers: 6,
      choose: { min: 3, default: 4 },
      countsBase: true,
    });
    expect(nb3.capabilities.upscale?.tiers).toEqual(["2K", "4K", "8K"]);
    expect(nb21.capabilities.ops).toMatchObject({ inpaint: false, upscale: false, decomposeLayers: false });
    expect(nb21.capabilities.transparency).toBe(false);
    expect(nb21.capabilities.resolution?.tiers).toEqual(["1K", "2K", "4K"]);
    for (const m of [nb3, nb21]) {
      expect(m.capabilities.references.max).toBe(14);
      expect(m.capabilities.marks?.kinds).toEqual(["point", "box", "circle", "stroke", "arrow"]);
      expect(m.capabilities.extraSchema?.properties.thinking).toMatchObject({
        enum: ["minimal", "medium", "high"],
        default: "medium",
      });
      expect(Object.keys(m.capabilities.extraSchema?.properties ?? {})).toContain("imageSearch");
      // Batch only for what the batch path maps.
      expect(m.speeds?.map((s) => [s.id, s.ops])).toEqual([["batch", ["generate", "edit"]]]);
    }
    expect(Object.keys(flash.capabilities.extraSchema?.properties ?? {})).toContain("imageSearch");
  });

  test("slow work gets the longer timeout", () => {
    const base = { jobDeadlineMs: 900_000 };
    expect(speedTimeouts(nb3, "standard", base, call()).attemptTimeoutMs).toBe(120_000);
    for (const heavy of [
      call({ op: "decompose" }),
      call({ op: "upscale" }),
      call({ resolution: "8K" }),
      call({ providerOptions: { fileType: "svg" } }),
    ]) {
      expect(heavyCall(heavy)).toBe(true);
      expect(speedTimeouts(nb3, "standard", base, heavy).attemptTimeoutMs).toBe(600_000);
    }
    expect(speedTimeouts(nb21, "standard", base, call({ resolution: "4K" })).attemptTimeoutMs).toBe(300_000);
    // Models without a heavy timeout keep their own.
    expect(speedTimeouts(flash, "standard", base, call({ resolution: "4K" })).attemptTimeoutMs).toBe(120_000);
  });
});

describe("what each job sends", () => {
  test("a plain image thinks at medium and asks for a PNG", () => {
    expect(toGeminiRequest(nb3, call(), [])).toEqual({
      contents: [{ role: "user", parts: [{ text: "A bicycle poster" }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "1:1", imageSize: "1K" },
        responseFormat: { image: { mimeType: "IMAGE_PNG" } },
        thinkingConfig: { thinkingLevel: "MEDIUM" },
      },
    });
    // 2.1 has no PNG out or background: only its thinking level.
    expect(toGeminiRequest(nb21, call({ model: nb21.key }), []).generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "1:1", imageSize: "1K" },
      thinkingConfig: { thinkingLevel: "MEDIUM" },
    });
  });

  test("a transparent background, JPEG out, and searches", () => {
    const transparent = toGeminiRequest(
      nb3,
      call({ background: "transparent", output: { format: "jpeg" } }),
      [],
    );
    expect(transparent.generationConfig).toMatchObject({
      imageConfig: { background: "TRANSPARENT" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    expect(
      toGeminiRequest(nb3, call({ output: { format: "jpeg" } }), []).generationConfig.responseFormat,
    ).toEqual({
      image: { mimeType: "IMAGE_JPEG" },
    });
    expect(toGeminiRequest(nb3, call({ providerOptions: { grounding: true } }), []).tools).toEqual([
      { googleSearch: {} },
    ]);
    expect(
      toGeminiRequest(nb21, call({ providerOptions: { grounding: true, imageSearch: true } }), []).tools,
    ).toEqual([{ googleSearch: { searchTypes: { webSearch: {}, imageSearch: {} } } }]);
    expect(toGeminiRequest(flash, call({ providerOptions: { imageSearch: true } }), []).tools).toEqual([
      { googleSearch: { searchTypes: { imageSearch: {} } } },
    ]);
    // Older models keep their two levels and never send one they weren't asked for.
    expect(toGeminiRequest(flash, call(), []).generationConfig.thinkingConfig).toBeUndefined();
  });

  test("an SVG thinks hard, with no search, transparency or PNG setting", () => {
    const body = toGeminiRequest(
      nb3,
      call({
        background: "transparent",
        providerOptions: { fileType: "svg", grounding: true, thinking: "minimal" },
      }),
      [],
    );
    expect(body.generationConfig).toEqual({
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "1:1", imageSize: "1K", task: "SVG_LAYERING" },
      thinkingConfig: { thinkingLevel: "HIGH" },
    });
    expect(body.tools).toBeUndefined();
  });

  test("a mask edit labels its base and mask, and sends no size", () => {
    const body = toMaskEditRequest(nb3, call({ op: "inpaint" }), {
      base: image,
      mask: image,
      references: [image],
    });
    expect(body.contents[0]!.parts).toEqual([
      { text: "A bicycle poster" },
      { inlineData: image, imageMetadata: { referenceType: "BASE_IMAGE" } },
      { inlineData: image, imageMetadata: { referenceType: "MASK" } },
      { inlineData: image },
    ]);
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
      thinkingConfig: { thinkingLevel: "MEDIUM" },
    });
  });

  test("layers ask for N full-canvas images in a PNG, thinking hard", () => {
    const body = toLayersRequest(
      call({ op: "decompose", promptAfterPreset: "", layers: { size: "2K" } }),
      image,
      4,
    );
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { imageSize: "2K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
      thinkingConfig: { thinkingLevel: "HIGH" },
    });
    expect(layersPrompt(4)).toContain("exactly 4 full-canvas");
    expect(layersPrompt(3, "the bike, the cat.")).toContain("Separate these parts: the bike, the cat.");
    expect(
      toLayersRequest(call({ op: "decompose", layers: { size: "auto" } }), image, 4).generationConfig
        .imageConfig,
    ).toBeUndefined();
  });

  test("an upscale sends the image alone", () => {
    expect(toUpscaleRequest(image, "4K")).toEqual({
      contents: [{ role: "user", parts: [{ inlineData: image }] }],
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { task: "UPSCALE", imageSize: "4K" } },
    });
  });

  test("marks are numbered, never named by colour", () => {
    const { prompt, drawings } = promptWithMarks("Make it brighter", [
      { kind: "point", at: { x: 0.5, y: 0.5 }, color: "#ff0000", note: "a small lamp" },
      {
        kind: "box",
        from: { x: 0.1, y: 0.1 },
        to: { x: 0.4, y: 0.3 },
        color: "#00ff00",
        material: "brushed steel",
      },
      { kind: "arrow", from: { x: 0.2, y: 0.8 }, to: { x: 0.7, y: 0.8 }, color: "#0000ff" },
    ]);
    expect(prompt).toMatchSnapshot();
    expect(prompt).not.toMatch(/\b(red|green|blue)\b|#/i);
    expect(drawings.get(1)!.map((d) => [d.kind, d.label])).toEqual([
      ["point", "1"],
      ["box", "2"],
      ["arrow", "3"],
    ]);
  });
});

describe("against the fake", () => {
  const provider = createGoogleProvider();
  const context = (assets = new MemoryAssetSink()) =>
    createTestContext({
      fetch: createFakeFetch({ delayMs: 0, maxEdge: 2048 }),
      credentials: { apiKey: "test-key-123456" },
      assets,
    });
  const result = async (req: NormalizedRequest, assets?: MemoryAssetSink) => {
    const ctx = context(assets);
    const handle = await provider.model(nb3.key, nb3).submit(req, ctx);
    const update = await provider.model(nb3.key, nb3).poll(handle, ctx);
    if (update.state !== "succeeded") throw new Error(`Expected success, got ${update.state}`);
    return { result: update.result!, ctx };
  };

  test("a generation is priced from Google's own token counts", async () => {
    const { result: r } = await result(call());
    expect(r.images).toHaveLength(1);
    expect(r.cost?.confidence).toBe("reconciled");
    // 1,120 image tokens at $30/M, thinking 700 at $7.50/M, the prompt at $1.50/M.
    expect(r.cost?.amount).toBeCloseTo((1120 * 30 + 700 * 7.5 + 4 * 1.5) / 1e6, 6);
  });

  test("a mask edit reads the mask in black and white and keeps the base's size", async () => {
    const assets = new MemoryAssetSink();
    const base = await assets.add(await gradientPng(1024, 768, 3));
    const mask = await assets.add(await maskPng(1024, 768, { x: 0, y: 0, width: 512, height: 384 }));
    const { result: r } = await result(
      call({ op: "inpaint", base: { assetId: base, role: "base" }, mask: { assetId: mask } }),
      assets,
    );
    expect(assets.masksRead).toEqual([mask]);
    expect(r.images[0]).toMatchObject({ width: 1024, height: 768 });
  });

  test("a layer split files a Background and full-canvas layers in order", async () => {
    const assets = new MemoryAssetSink();
    const base = await assets.add(await gradientPng(1024, 1024, 5));
    const { result: r } = await result(
      call({
        op: "decompose",
        base: { assetId: base, role: "base" },
        layers: { size: "auto", maxLayers: 4 },
      }),
      assets,
    );
    expect(r.images.map((i) => [i.layer?.role, i.layer?.zIndex, i.layer?.name, i.layer?.box])).toEqual([
      ["base", 0, "Background", undefined],
      ["layer", 1, "Layer 1", [0, 0, 1024, 1024]],
      ["layer", 2, "Layer 2", [0, 0, 1024, 1024]],
      ["layer", 3, "Layer 3", [0, 0, 1024, 1024]],
    ]);
    expect(r.usage?.imagesBilled).toBe(4);
  });

  test("an upscale to 8K from a 1K image goes via 2K, both steps billed", async () => {
    const assets = new MemoryAssetSink();
    const base = await assets.add(await gradientPng(1024, 1024, 7));
    const { result: r } = await result(
      call({ op: "upscale", base: { assetId: base, role: "base" }, resolution: "8K", promptAfterPreset: "" }),
      assets,
    );
    expect(r.images[0]?.upscale).toEqual({ to: "8K", via: "2K", from: { width: 1024, height: 1024 } });
    // The images sent in aren't billed: 2K (1,680) then 8K (11,340) image tokens.
    expect(r.cost?.amount).toBeCloseTo(((1 + 1) * 1.5 + (1680 + 11_340) * 30) / 1e6, 6);
  });

  test("an SVG is kept beside its PNG preview", async () => {
    const { result: r, ctx } = await result(call({ providerOptions: { fileType: "svg" } }));
    const svg = r.images[0]?.svg;
    expect(svg).toBeDefined();
    expect(new TextDecoder().decode(ctx.assets.files.get(svg!.fileId)!.bytes)).toStartWith("<svg");
  });

  test("marks are drawn with their numbers on the image they're on", async () => {
    const assets = new MemoryAssetSink();
    const base = await assets.add(await gradientPng(1024, 1024, 9));
    await result(
      call({
        op: "edit",
        base: { assetId: base, role: "base" },
        marks: [{ kind: "box", from: { x: 0.1, y: 0.1 }, to: { x: 0.5, y: 0.5 }, color: "#ff0000" }],
      }),
      assets,
    );
    expect(assets.drawn).toEqual([
      { assetId: base, drawings: [expect.objectContaining({ kind: "box", label: "1" })] },
    ]);
  });
});

describe("prices", () => {
  const est = (req: Partial<NormalizedRequest> & Record<string, unknown>) =>
    estimate(nb3, { batch: 1, ...req } as Parameters<typeof estimate>[1]);

  test("an image at 1K, with thinking at medium", () => {
    const e = est({ op: "generate", resolution: "1K" });
    expect(e.breakdown).toEqual([
      { part: "images", min: 0.0336, max: 0.0336, count: 1, tier: "1K" },
      { part: "thinking", min: 0.00375, max: 0.009 },
    ]);
    expect(e.min).toBeCloseTo(0.03735, 6);
    expect(est({ op: "generate", resolution: "8K" }).breakdown?.[0]).toMatchObject({
      min: 0.3402,
      tier: "8K",
    });
  });

  test("a mask edit bills by its base's pixels, its mask as one more image", () => {
    const small = est({
      op: "inpaint",
      mask: { assetId: newId() },
      base: { assetId: newId(), role: "base" },
      inputImageSizes: [{ width: 1024, height: 1024 }],
    });
    expect(small.breakdown?.[0]).toMatchObject({ part: "images", min: 0.0336, tier: "1K" });
    expect(small.breakdown?.filter((r) => r.part === "inputs")).toHaveLength(2);
    const large = est({
      op: "inpaint",
      mask: { assetId: newId() },
      base: { assetId: newId(), role: "base" },
      inputImageSizes: [{ width: 2048, height: 1536 }],
    });
    expect(large.breakdown?.[0]).toMatchObject({ min: 0.0504, tier: "2K" });
    expect(large.basis).toContain("+ the image you're editing ($0.002) + its mask ($0.002) + thinking");
  });

  test("layers: the count chosen includes the background, one more or fewer", () => {
    const e = est({
      op: "decompose",
      layers: { size: "1K", maxLayers: 4 },
      base: { assetId: newId(), role: "base" },
    });
    expect(e.breakdown?.[0]).toMatchObject({ part: "images", count: 5 });
    expect(e.min).toBeCloseTo(0.0336 * 3 + 0.00168 + 0.075, 4);
    expect(e.basis).toContain("3 to 5 layers, background included");
  });

  test("an upscale: nothing for the image sent; two steps when it's too small for 8K", () => {
    const two = est({
      op: "upscale",
      resolution: "8K",
      base: { assetId: newId(), role: "base" },
      inputImageSizes: [{ width: 1152, height: 1536 }],
    });
    expect(two).toMatchObject({ min: 0.3906, max: 0.3906, confidence: "exact" });
    expect(two.breakdown).toEqual([
      { part: "step", tier: "2K", min: 0.0504, max: 0.0504 },
      { part: "step", tier: "8K", min: 0.3402, max: 0.3402 },
    ]);
    const one = est({
      op: "upscale",
      resolution: "8K",
      base: { assetId: newId(), role: "base" },
      inputImageSizes: [{ width: 2304, height: 3072 }],
    });
    expect(one.min).toBe(0.3402);
    expect(
      est({ op: "upscale", resolution: "4K", inputImageSizes: [{ width: 1152, height: 1536 }] }).min,
    ).toBe(0.1134);
  });

  test("an SVG: two images, its text, and high thinking", () => {
    const e = est({ op: "generate", resolution: "1K", providerOptions: { fileType: "svg" } });
    expect(e.breakdown?.map((r) => r.part)).toEqual(["images", "images", "text", "thinking"]);
    expect(e.min).toBeCloseTo(0.0336 * 2 + 0.015 + 0.045, 6);
    expect(e.basis).toBe(
      "1 × $0.034 (1K) + the PNG preview ($0.034) + the SVG's text ($0.015–$0.03) + thinking ($0.045–$0.09)",
    );
  });

  test("the Upscale menu's sizes", () => {
    const rules = nb3.capabilities.upscale!;
    const from = { width: 1152, height: 1536 };
    expect(upscaleSize(rules, "2K", from)).toEqual({ width: 2304, height: 3072 });
    expect(upscaleSize(rules, "4K", from)).toEqual({ width: 4608, height: 6144 });
    expect(upscaleSize(rules, "8K", from)).toEqual({ width: 7008, height: 9344 });
    // A long side of 4096 is enough for 8K in one step, however thin.
    expect(upscaleStep(rules, "8K", { width: 512, height: 4096 })).toBeUndefined();
    expect(upscaleStep(rules, "8K", { width: 1024, height: 1024 })).toBe("2K");
  });

  test("a run's cost from usage, at the speed served", () => {
    const usage = {
      promptTokenCount: 1224,
      candidatesTokenCount: 4480,
      thoughtsTokenCount: 15_191,
      candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 4480 }],
    };
    // The live 4-layer split (README.md): $0.2502.
    expect(costOf("gemini-nano-banana-3", [usage], "standard")?.amount).toBeCloseTo(0.250169, 5);
    expect(costOf("gemini-nano-banana-3", [usage], "batch")?.amount).toBeCloseTo(0.250169 / 2, 5);
    expect(costOf("gemini-3-pro-image", [usage], "standard")).toBeUndefined();
  });

  test("thought signatures are left out of the log", () => {
    const body = {
      candidates: [{ content: { parts: [{ thoughtSignature: "x".repeat(5000), text: "ok" }] } }],
    };
    expect(withoutImageData(body).candidates?.[0]?.content?.parts?.[0]?.thoughtSignature).toBe(
      "[5000 characters]",
    );
  });
});

describe("recorded answers (live, 2026-12-09, images shrunk)", () => {
  const usage = (f: { response: { body: { usageMetadata?: unknown } } }) =>
    f.response.body.usageMetadata as UsageMetadata;
  const cost = (f: Parameters<typeof usage>[0], model = "gemini-nano-banana-3") =>
    costOf(model, [usage(f)], "standard")?.amount;

  test("each job's parts and what it cost", () => {
    expect(pickImages(generated.response.body).map((i) => i.mimeType)).toEqual(["image/jpeg"]);
    expect(cost(generated)).toBeCloseTo(0.039, 3);
    // Four layers in one answer, background first.
    expect(pickImages(layers.response.body)).toHaveLength(4);
    expect(cost(layers)).toBeCloseTo(0.2502, 4);
    // The image sent to upscale is billed as one prompt token.
    expect(usage(upscaled).promptTokenCount).toBe(1);
    expect(cost(upscaled)).toBeCloseTo(0.0504, 4);
    // An SVG comes after the tool calls, then its PNG preview.
    expect(pickSvg(svgFixture.response.body)?.mimeType).toBe("image/svg+xml");
    expect(pickImages(svgFixture.response.body).map((i) => i.mimeType)).toEqual(["image/png"]);
    expect(cost(svgFixture)).toBeCloseTo(0.1519, 4);
    expect(pickImages(transparent.response.body).map((i) => i.mimeType)).toEqual(["image/png"]);
    expect(cost(transparent)).toBeCloseTo(0.0376, 4);
    expect(cost(sketch)).toBeCloseTo(0.0453, 4);
    // A 1152 x 1536 base, billed at 2K: 2,240 image tokens in, 1,680 out.
    expect(cost(maskEdit)).toBeCloseTo(0.0617, 4);
    expect(cost(nb21Generated, "gemini-nano-banana-2.1")).toBeCloseTo(0.0448, 4);
  });
});
