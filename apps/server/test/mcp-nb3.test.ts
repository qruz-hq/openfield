import { afterEach, describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { uploadResponseSchema } from "@openfield/core";
import { canvasDocumentSchema } from "@openfield/core/canvas";
import { getAsset, getCanvas } from "@openfield/db";
import { saveKey, startTestServer, type TestServer } from "./helpers";
import { call, connectAgent, turnOnAgents } from "./mcp-helpers";
import { texture } from "./pixels";

// Nano Banana 3 through /mcp: its limits in list_models, the upscale tool (with the two-step 8K
// and a canvas to put the result on), separate_layers counting the background, and a model's own
// settings, a transparent background and an SVG's download link on generate_image.

let server: TestServer | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close().catch(() => {});
  client = undefined;
  await server?.close();
  server = undefined;
});

const NB3 = "google:gemini-nano-banana-3";
const PRO = "google:gemini-3-pro-image";

// biome-ignore lint/suspicious/noExplicitAny: tool answers are free-form JSON; each test checks what it needs.
type Json = Record<string, any>;

async function ready() {
  const s = await startTestServer();
  server = s;
  await saveKey(s);
  await turnOnAgents(s);
  client = await connectAgent(s);
  return { s, c: client };
}

async function upload(s: TestServer, width = 1024, height = 1024): Promise<string> {
  const form = new FormData();
  form.append("file", new File([await texture(width, height)], "photo"));
  const res = await s.request("/api/uploads", { method: "POST", body: form });
  return uploadResponseSchema.parse(await res.json()).asset.id;
}

describe("list_models on Nano Banana 3", () => {
  test("gives its Paint area limits, upscale sizes, layer count, options and transparency", async () => {
    const { c } = await ready();
    const models = (await call(c, "list_models", {})).json.models as Json[];
    const nb3 = models.find((m) => m.key === NB3)!;
    expect(nb3.maskLimits).toEqual({
      maxMegapixels: 4.2,
      minSide: 512,
      maxRatio: 8,
      opaque: true,
      keepRestByDefault: false,
    });
    expect(nb3.upscale).toMatchObject({ tiers: ["2K", "4K", "8K"], default: "2K" });
    expect(nb3.upscale.steps[0]).toContain("through 2K first");
    expect(nb3.layers).toMatchObject({ most: 6, choose: { min: 3, max: 6, default: 4 }, countsBase: true });
    expect(nb3.transparent).toBe(true);
    expect(Object.keys(nb3.options)).toEqual(
      expect.arrayContaining(["thinking", "grounding", "imageSearch", "fileType"]),
    );
    expect(nb3.options.fileType.values).toContain("svg");
    expect(nb3.can).toContain("upscale an image (upscale)");
    // A model with no mask rules of its own says nothing about them.
    expect(models.find((m) => m.key === PRO)!.maskLimits).toBeUndefined();
  });
});

describe("upscale", () => {
  test("8K from a 1K image is priced as two steps and says so", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const priced = await call(c, "upscale", { image, to: "8K", dryRun: true });
    expect(priced.isError).toBe(false);
    expect(priced.json).toMatchObject({
      dryRun: true,
      price: { usd: 0.3906 },
      upscaled: { from: { width: 1024, height: 1024 }, to: "8K", via: "2K" },
    });
  });

  test("makes the larger image, linked to its source, and puts it on a canvas", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const canvas = (await call(c, "create_canvas", { name: "Prints" })).json.canvasId as string;
    const made = await call(c, "upscale", { image, to: "2K", canvas, confirmCost: 1 });
    expect(made.isError).toBe(false);
    const json = made.json as Json;
    expect(json.status).toBe("succeeded");
    expect(json.price.usd).toBeGreaterThan(0);
    const assetId = json.images[0].assetId as string;
    expect(getAsset(s.services.db, assetId)).toMatchObject({ op: "upscale", parentAssetId: image });
    const doc = canvasDocumentSchema.parse(getCanvas(s.services.db, canvas)!.graph);
    const node = doc.nodes.find((n) => n.id === json.canvas.nodeId)!;
    expect(node).toMatchObject({ type: "image.upload", params: { assetIds: [assetId] } });
  });

  test("refuses in plain words what it can't do", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const tier = await call(c, "upscale", { image, to: "1K", dryRun: true });
    expect(tier.text).toBe("Nano Banana 3 upscales to 2K, 4K or 8K, not 1K.");
    const model = await call(c, "upscale", { image, to: "2K", model: PRO, dryRun: true });
    expect(model.text).toBe("Nano Banana Pro can't upscale. Call list_models for one with upscale.");
    const large = await call(c, "upscale", { image: await upload(s, 2048, 2048), to: "2K", dryRun: true });
    expect(large.text).toBe("This image is already 2048 × 2048. Pick a size above 2K.");
    const near = await call(c, "upscale", { image, to: "2K", near: "n_1", dryRun: true });
    expect(near.text).toBe("near only places the image on a canvas. Pass canvas too.");
    for (const r of [tier, model, large, near]) expect(r.text).not.toContain(String.fromCharCode(0x2014));
  });
});

describe("upscale onto a canvas", () => {
  test("a node that isn't there is refused before anything is spent", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const canvas = (await call(c, "create_canvas", { name: "Prints" })).json.canvasId as string;
    const refused = await call(c, "upscale", { image, to: "2K", canvas, near: "n_nothing", confirmCost: 1 });
    expect(refused.text).toBe("There's no node n_nothing on Prints. Call get_canvas for its node ids.");
    expect(s.services.db.$client.query("SELECT count(*) AS n FROM job_sets").get()).toEqual({ n: 0 });
  });

  test("counts as changing a canvas too, so Ask on that asks", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const canvas = (await call(c, "create_canvas", { name: "Prints" })).json.canvasId as string;
    await s.json("/api/settings", {
      method: "PATCH",
      body: { agentPermissions: { change_canvases: "ask" } },
    });
    const asked = await call(c, "upscale", { image, to: "2K", canvas, dryRun: true });
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain("change a canvas");
    // Without a canvas it's only making images.
    expect((await call(c, "upscale", { image, to: "2K", dryRun: true })).isError).toBe(false);
  });
});

describe("separate_layers on Nano Banana 3", () => {
  test("takes 3 to 6 layers with the background counted, and refuses the rest", async () => {
    const { s, c } = await ready();
    const image = await upload(s);
    const priced = await call(c, "separate_layers", { image, model: NB3, maxLayers: 4, dryRun: true });
    expect(priced.isError).toBe(false);
    expect((priced.json as Json).price.usd).toBeGreaterThan(0);
    for (const count of [2, 7]) {
      const refused = await call(c, "separate_layers", { image, model: NB3, maxLayers: count, dryRun: true });
      expect(refused.text).toBe(`Nano Banana 3 makes 3 to 6 layers, background included, not ${count}.`);
    }
  });
});

describe("generate_image options on Nano Banana 3", () => {
  test("an SVG comes back with a link to download it, never its text", async () => {
    const { c } = await ready();
    const made = await call(c, "generate_image", {
      prompt: "OPEN DAILY poster",
      model: NB3,
      options: { fileType: "svg" },
      confirmCost: 1,
    });
    expect(made.isError).toBe(false);
    const image = (made.json as Json).images[0];
    expect(image.svg.url).toBe(`http://127.0.0.1:${server!.services.port}/files/svg/${image.assetId}`);
    expect(image.svg.file).toMatch(/\.svg$/);
    expect(made.text).not.toContain("<svg");
  });

  test("options and a transparent background are checked against the model", async () => {
    const { c } = await ready();
    const ok = await call(c, "estimate", {
      prompt: "a sticker",
      model: NB3,
      options: { thinking: "high", grounding: true },
      transparent: true,
    });
    expect(ok.isError).toBe(false);
    const unknown = await call(c, "estimate", { prompt: "a cat", model: NB3, options: { mood: "calm" } });
    expect(unknown.text).toStartWith('Nano Banana 3 has no option "mood". Its options are ');
    const bad = await call(c, "estimate", { prompt: "a cat", model: NB3, options: { thinking: "max" } });
    expect(bad.text).toBe('Nano Banana 3\'s thinking takes "minimal", "medium", "high", not "max".');
    const clear = await call(c, "estimate", { prompt: "a cat", model: PRO, transparent: true });
    expect(clear.text).toBe(
      "Nano Banana Pro can't make a transparent background. Call list_models for one with transparent.",
    );
    const both = await call(c, "estimate", {
      prompt: "a logo",
      model: NB3,
      options: { fileType: "svg" },
      transparent: true,
    });
    expect(both.text).toBe("An SVG can't have a transparent background. Leave out one of them.");
  });
});
