import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  assetDetailResponseSchema,
  errorEnvelopeSchema,
  jobSetAcceptedSchema,
  newId,
  type UploadResponse,
  uploadResponseSchema,
} from "@openfield/core";
import { assetsForJobSets, getAsset, getJobSet } from "@openfield/db";
import sharp from "sharp";
import { marksSvg } from "../src/files/marks";
import { completed, saveKey, startTestServer, type TestServer } from "./helpers";
import { quarterMask } from "./pixels";

// Nano Banana 3 on the server: its Paint area checked before anything is spent, upscale through
// POST /api/upscale, a layer split named the way it comes back, and an SVG kept with its image and
// only ever served as a download.

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const NB3 = "google:gemini-nano-banana-3";

async function ready(): Promise<TestServer> {
  const s = await startTestServer();
  await saveKey(s);
  return s;
}

async function upload(bytes: Uint8Array): Promise<UploadResponse["asset"]> {
  const form = new FormData();
  form.append("file", new File([bytes], "photo"));
  const res = await server!.request("/api/uploads", { method: "POST", body: form });
  return uploadResponseSchema.parse(await res.json()).asset;
}

const photo = async (width: number, height: number, alpha = false) =>
  new Uint8Array(
    await sharp({
      create: { width, height, channels: alpha ? 4 : 3, background: alpha ? "#3a6ea580" : "#3a6ea5" },
    })
      .png()
      .toBuffer(),
  );

async function mask(baseId: string, width: number, height: number): Promise<string> {
  const form = new FormData();
  form.append("mask", new File([await quarterMask(width, height)], "mask.png"));
  form.append("baseAssetId", baseId);
  const res = await server!.request("/api/masks", { method: "POST", body: form });
  return uploadResponseSchema.parse(await res.json()).asset.id;
}

const editBody = (overrides: Record<string, unknown>) => ({
  idempotencyKey: newId(),
  model: NB3,
  op: "inpaint",
  prompt: "a red door",
  size: { kind: "auto" },
  batch: 1,
  source: "detail_editor",
  ...overrides,
});

const madeBy = (jobSetId: string) => assetsForJobSets(server!.services.db, [jobSetId]);

describe("Paint area on Nano Banana 3", () => {
  test("a base it can't take is refused before anything is made, in plain words", async () => {
    server = await ready();
    const big = await upload(await photo(2400, 2400));
    const res = await server.json("/api/edit", {
      method: "POST",
      body: editBody({
        base: { assetId: big.id, role: "base" },
        mask: { assetId: await mask(big.id, 2400, 2400) },
      }),
    });
    expect(res.status).toBe(400);
    expect(errorEnvelopeSchema.parse(res.body).error.userMessage).toBe(
      "Too big for Nano Banana 3. It changes painted areas on images up to 2048 × 2048. This one is 2400 × 2400. Choose another model, or point at the change with Sketch & point.",
    );

    const small = await upload(await photo(640, 480));
    const tooSmall = await server.json("/api/edit", {
      method: "POST",
      body: editBody({
        base: { assetId: small.id, role: "base" },
        mask: { assetId: await mask(small.id, 640, 480) },
      }),
    });
    expect(errorEnvelopeSchema.parse(tooSmall.body).error.userMessage).toContain(
      "Too small for Nano Banana 3",
    );

    const clear = await upload(await photo(1024, 1024, true));
    const seeThrough = await server.json("/api/edit", {
      method: "POST",
      body: editBody({
        base: { assetId: clear.id, role: "base" },
        mask: { assetId: await mask(clear.id, 1024, 1024) },
      }),
    });
    expect(errorEnvelopeSchema.parse(seeThrough.body).error.userMessage).toContain("see-through");
    const sets = server.services.db.$client.query("SELECT count(*) AS n FROM job_sets").get() as {
      n: number;
    };
    expect(sets.n).toBe(0);
  });

  test("the model takes the mask, and Keep the rest is off unless asked", async () => {
    server = await ready();
    const base = await upload(await photo(1024, 768));
    const maskId = await mask(base.id, 1024, 768);
    const res = await server.json("/api/edit", {
      method: "POST",
      body: editBody({ base: { assetId: base.id, role: "base" }, mask: { assetId: maskId } }),
    });
    expect(res.status).toBe(202);
    const accepted = jobSetAcceptedSchema.parse(res.body);
    const set = getJobSet(server.services.db, accepted.jobSet.id)!;
    expect(set.requestJson).toMatchObject({ op: "inpaint", mask: { assetId: maskId, composite: false } });
    await completed(server, accepted.jobSet.id);
    const [made] = madeBy(accepted.jobSet.id);
    expect(made).toMatchObject({ width: 1024, height: 768, parentAssetId: base.id, maskAssetId: maskId });
  });

  test("marks with a mask stay a whole-image edit (Sketch & point)", async () => {
    server = await ready();
    const base = await upload(await photo(1024, 1024));
    const maskId = await mask(base.id, 1024, 1024);
    const res = await server.json("/api/edit", {
      method: "POST",
      body: editBody({
        op: "edit",
        base: { assetId: base.id, role: "base" },
        mask: { assetId: maskId },
        marks: [{ kind: "point", at: { x: 0.2, y: 0.2 }, color: "#ff3b30", note: "a lamp" }],
      }),
    });
    expect(res.status).toBe(202);
    const set = getJobSet(server.services.db, jobSetAcceptedSchema.parse(res.body).jobSet.id)!;
    expect(set.requestJson.op).toBe("edit");
  });
});

describe("POST /api/upscale", () => {
  test("files a new image linked to its source, with the steps it took", async () => {
    server = await ready();
    const source = await upload(await photo(1024, 1024));
    const res = await server.json("/api/upscale", {
      method: "POST",
      body: { idempotencyKey: newId(), model: NB3, image: source.id, to: "8K" },
    });
    expect(res.status).toBe(202);
    const accepted = jobSetAcceptedSchema.parse(res.body);
    // Two steps, priced as such: to 2K, then 8K.
    expect(accepted.jobSet.costEstimateUsd).toBe(0.3906);
    const set = getJobSet(server.services.db, accepted.jobSet.id)!;
    expect(set.op).toBe("upscale");
    expect(set.requestJson).toMatchObject({ op: "upscale", resolution: "8K", promptAfterPreset: "" });
    await completed(server, accepted.jobSet.id, 10_000);
    const [made] = madeBy(accepted.jobSet.id);
    expect(made).toMatchObject({ kind: "edited", op: "upscale", parentAssetId: source.id });
    expect(made!.opParams).toMatchObject({
      upscale: { to: "8K", via: "2K", from: { width: 1024, height: 1024 } },
    });
  });

  test("a tier or image the model can't upscale is refused", async () => {
    server = await ready();
    const source = await upload(await photo(1024, 1024));
    const wrong = await server.json("/api/upscale", {
      method: "POST",
      body: { idempotencyKey: newId(), model: NB3, image: source.id, to: "1K" },
    });
    expect(wrong.status).toBe(400);
    expect(errorEnvelopeSchema.parse(wrong.body).error.userMessage).toBe(
      "Nano Banana 3 upscales to 2K, 4K, 8K.",
    );
    const notHere = await server.json("/api/upscale", {
      method: "POST",
      body: { idempotencyKey: newId(), model: "google:gemini-3-pro-image", image: source.id, to: "2K" },
    });
    expect(notHere.status).toBe(400);
  });
});

describe("layers on Nano Banana 3", () => {
  test("a split names its base Background and keeps every layer full size", async () => {
    server = await ready();
    const source = await upload(await photo(1024, 1024));
    const res = await server.json("/api/layers", {
      method: "POST",
      body: { idempotencyKey: newId(), model: NB3, image: source.id, maxLayers: 4 },
    });
    expect(res.status).toBe(202);
    const accepted = jobSetAcceptedSchema.parse(res.body);
    await completed(server, accepted.jobSet.id, 10_000);
    const stack = await server.json<{ layers: { name: string | null; role: string; box: number[] }[] }>(
      `/api/layers/${accepted.jobSet.id}`,
    );
    expect(stack.status).toBe(200);
    expect(stack.body.layers.map((l) => [l.role, l.name, l.box])).toEqual([
      ["base", "Background", [0, 0, 1024, 1024]],
      ["layer", "Layer 1", [0, 0, 1024, 1024]],
      ["layer", "Layer 2", [0, 0, 1024, 1024]],
      ["layer", "Layer 3", [0, 0, 1024, 1024]],
    ]);
  });
});

describe("SVG with editable text", () => {
  test("is kept with its image, served only as a download, and goes with it for good", async () => {
    server = await ready();
    const res = await server.json("/api/generate", {
      method: "POST",
      body: {
        idempotencyKey: newId(),
        model: NB3,
        op: "generate",
        prompt: "OPEN DAILY poster",
        size: { kind: "aspect", ratio: "1:1" },
        batch: 1,
        source: "composer",
        providerOptions: { fileType: "svg" },
      },
    });
    expect(res.status).toBe(202);
    const accepted = jobSetAcceptedSchema.parse(res.body);
    await completed(server, accepted.jobSet.id, 10_000);
    const [made] = madeBy(accepted.jobSet.id);
    const row = getAsset(server.services.db, made!.id)!;
    expect(row.svgPath).toMatch(/\.svg$/);

    const detail = assetDetailResponseSchema.parse((await server.json(`/api/assets/${made!.id}`)).body);
    expect(detail.asset.svgBytes).toBe(row.svgBytes!);

    const file = await server.request(`/files/svg/${made!.id}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/svg+xml");
    expect(file.headers.get("content-disposition")).toStartWith("attachment;");
    expect(file.headers.get("content-disposition")).toContain(".svg");
    expect(file.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await file.text()).toStartWith("<svg");

    const svgFile = server.services.ingest.fileOf(row.svgPath!);
    expect(existsSync(svgFile)).toBe(true);
    for (const action of ["delete", "purge"])
      expect(
        (await server.json("/api/assets/bulk", { method: "POST", body: { ids: [made!.id], action } })).status,
      ).toBe(200);
    expect(existsSync(svgFile)).toBe(false);
  });
});

describe("marks drawn for Gemini", () => {
  test("every kind gets its number in a badge, drawn without fonts", () => {
    const svg = marksSvg(
      [
        { kind: "point", points: [{ x: 0.5, y: 0.5 }], color: "#FF2D2D", width: 0.006, label: "1" },
        {
          kind: "box",
          points: [
            { x: 0.1, y: 0.1 },
            { x: 0.4, y: 0.3 },
          ],
          color: "#FF2D2D",
          width: 0.006,
          label: "12",
        },
      ],
      1000,
      800,
    );
    expect(svg).toContain("<rect");
    expect(svg.match(/<circle/g)?.length).toBe(4);
    expect(svg).not.toContain("<text");
  });
});
