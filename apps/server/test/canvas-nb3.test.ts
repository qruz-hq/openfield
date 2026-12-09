import { afterEach, describe, expect, test } from "bun:test";
import { uploadResponseSchema } from "@openfield/core";
import { canvasDocumentSchema } from "@openfield/core/canvas";
import { assetsForJobSets, getAsset, getCanvas, getJobSet, jobSetsOfRun } from "@openfield/db";
import { finished, image, newCanvas } from "./canvas-helpers";
import { saveKey, startTestServer, type TestServer } from "./helpers";

// Nano Banana 3 on a canvas run, end to end on the fake Google: a Generate node's Advanced settings
// reach the request and its price, an Upscale node runs in two steps, and an SVG is kept with its
// image.

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const NB3 = "google:gemini-nano-banana-3";
const tab = { kind: "tab" as const, tabId: "tab-nb3canvas" };

async function ready() {
  server = await startTestServer();
  await saveKey(server);
  return server;
}

/** A canvas with these nodes, by alias, and their ids. */
async function canvasWith(s: TestServer, edits: Parameters<TestServer["services"]["canvases"]["edit"]>[1]) {
  const canvas = await newCanvas(s, { name: "Posters" });
  const { aliases } = s.services.canvases.edit(canvas.id, edits, tab);
  return { canvasId: canvas.id, aliases };
}

const resultOf = (s: TestServer, canvasId: string, nodeId: string) =>
  canvasDocumentSchema.parse(getCanvas(s.services.db, canvasId)!.graph).nodes.find((n) => n.id === nodeId)!
    .result!;

const requestsOf = (s: TestServer, runId: string) =>
  jobSetsOfRun(s.services.db, runId).map((set) => getJobSet(s.services.db, set.id)!.requestJson);

describe("a Generate node's Advanced settings on a canvas run", () => {
  test("an SVG and a transparent background go with the request, and the SVG is priced in", async () => {
    const s = await ready();
    const { canvasId, aliases } = await canvasWith(s, [
      { op: "add_node", as: "plain", type: "image.generate", params: { model: NB3, prompt: "OPEN DAILY" } },
      {
        op: "add_node",
        as: "svg",
        type: "image.generate",
        params: { model: NB3, prompt: "OPEN DAILY", providerOptions: { fileType: "svg", grounding: true } },
      },
      {
        op: "add_node",
        as: "clear",
        type: "image.generate",
        params: { model: NB3, prompt: "a sticker", background: "transparent", output: "png" },
      },
    ]);
    const priced = await s.services.canvasRuns.runScope(canvasId, { scope: "all", dryRun: true });
    const each = Object.fromEntries(priced.nodes.map((n) => [n.nodeId, n.estimate.max]));
    // The SVG's preview and its text cost more than the plain image.
    expect(each[aliases.svg!]!).toBeGreaterThan(each[aliases.plain!]!);

    const run = await s.services.canvasRuns.runScope(canvasId, { scope: "all" });
    expect((await finished(s, run.runId!, 20_000)).status).toBe("succeeded");
    const asked = requestsOf(s, run.runId!);
    // Search goes: an SVG is one plain turn.
    expect(asked.find((r) => r.providerOptions?.fileType === "svg")?.providerOptions).toEqual({
      fileType: "svg",
    });
    expect(asked.some((r) => r.background === "transparent")).toBe(true);
    const [svgImage] = resultOf(s, canvasId, aliases.svg!).assetIds;
    expect(getAsset(s.services.db, svgImage!)!.svgPath).toMatch(/\.svg$/);
  });
});

describe("an Upscale node on a canvas run", () => {
  test("8K from a 1K image runs in two steps, priced as both, linked to its source", async () => {
    const s = await ready();
    const form = new FormData();
    form.append("file", new File([await image("png", { width: 1024, height: 1024 })], "photo.png"));
    const photo = uploadResponseSchema.parse(
      await (await s.request("/api/uploads", { method: "POST", body: form })).json(),
    ).asset.id;
    const { canvasId, aliases } = await canvasWith(s, [
      { op: "add_node", as: "u", type: "image.upload", params: { assetIds: [photo!] } },
      { op: "add_node", as: "x", type: "image.upscale", params: { model: NB3, to: "8K" } },
      { op: "connect", source: "u", target: "x" },
    ]);
    const priced = await s.services.canvasRuns.runScope(canvasId, { scope: "all", dryRun: true });
    // To 2K, then 8K: both steps billed.
    expect(priced.estimate.max).toBe(0.3906);

    const run = await s.services.canvasRuns.runScope(canvasId, { scope: "all" });
    const done = await finished(s, run.runId!, 20_000);
    expect(done.status).toBe("succeeded");
    const [set] = jobSetsOfRun(s.services.db, run.runId!);
    expect(getJobSet(s.services.db, set!.id)!.requestJson).toMatchObject({ op: "upscale", resolution: "8K" });
    const [made] = resultOf(s, canvasId, aliases.x!).assetIds;
    expect(getAsset(s.services.db, made!)).toMatchObject({ op: "upscale", parentAssetId: photo });
    expect(getAsset(s.services.db, made!)!.opParams).toMatchObject({ upscale: { to: "8K", via: "2K" } });
    expect(assetsForJobSets(s.services.db, [set!.id])).toHaveLength(1);
    // Up to date now: a second Run all skips it for free.
    expect(
      (await s.services.canvasRuns.runScope(canvasId, { scope: "all", dryRun: true })).upToDate,
    ).toContain(aliases.x!);
  });
});
