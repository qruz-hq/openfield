import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import { newId } from "../packages/core/src/ids.ts";
import type { CanvasDetail } from "../packages/core/src/schemas/canvas.ts";
import { api, FAKE_KEY, SESSION_HEADER, sessionToken } from "./support";

// Nano Banana 3 on the canvas, against the fake Google: the Upscale node (design skTEoWuBgt, its
// card YcOliJxJdN), a Layers node that counts the background (dO9QETCGPk), an Edit node whose
// default model follows the image it gets, a Generate node's Advanced settings, and a canvas archive
// that carries an image's SVG.

test.describe.configure({ mode: "serial" });
// The design is drawn in the dark theme.
test.use({ colorScheme: "dark" });
test.setTimeout(60_000);

const NB3 = "google:gemini-nano-banana-3";
const SHOTS = process.env.OPENFIELD_E2E_SHOTS;

const pane = (page: Page) => page.locator(".of-canvas:not(.of-capture)");
const nodeOf = (page: Page, id: string) => pane(page).locator(`.react-flow__node[data-id="${id}"]`);
const handleOf = (page: Page, id: string, side: "source" | "target", port: string) =>
  pane(page).locator(`.react-flow__handle.${side}[data-nodeid="${id}"][data-handleid="${port}"]`);

let prompts = 0;
const unique = (words: string) => `${words} ${Date.now().toString(36)}${prompts++}`;

const isPost = (path: RegExp) => (request: Request) =>
  request.method() === "POST" && path.test(new URL(request.url()).pathname);

/** What the browser drew, for comparing against the design's node values. */
const drawn = (el: Locator) =>
  el.evaluate((node) => {
    const s = getComputedStyle(node);
    const r = node.getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      radius: s.borderTopLeftRadius,
      padding: `${s.paddingTop} ${s.paddingRight} ${s.paddingBottom} ${s.paddingLeft}`,
      gap: s.flexDirection === "column" ? s.rowGap : s.columnGap,
      justify: s.justifyContent,
      background: s.backgroundColor,
      display: s.display,
    };
  });

const font = (el: Locator) =>
  el.evaluate((node) => {
    const s = getComputedStyle(node);
    return `${s.fontSize} ${s.fontWeight}`;
  });

/** Waits out opening animations, so boxes are measured at their full size. */
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (a) => a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY || a.playState !== "running",
      ),
  );

/** A box's middle on screen, in canvas units from the top of `from`. */
async function middleBelow(page: Page, el: Locator, from: Locator) {
  const zoom = await page.evaluate(() => {
    const viewport = document.querySelector(".of-canvas:not(.of-capture) .react-flow__viewport");
    return new DOMMatrix(getComputedStyle(viewport!).transform).a;
  });
  const a = (await el.boundingBox())!;
  const b = (await from.boundingBox())!;
  return (a.y + a.height / 2 - b.y) / zoom;
}

/** Fits the view at a zoom of 1, so boxes read in canvas units. */
async function actualSize(page: Page) {
  await pane(page).click({ position: { x: 20, y: 400 } });
  await page.keyboard.press("Shift+0");
  await page.waitForTimeout(400);
}

async function shot(target: Page | Locator, name: string) {
  // Transitions jump to their end, so a segment that just changed isn't caught mid-fade.
  if (SHOTS) await target.screenshot({ path: `${SHOTS}/${name}.png`, animations: "disabled" });
}

/** An image Nano Banana 3 made through the API, as a run would make it; its id. */
async function nb3Image(
  request: APIRequestContext,
  token: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  const accepted = await api<{ jobSet: { id: string } }>(request, token, "POST", "/api/generate", {
    idempotencyKey: newId(),
    model: NB3,
    op: "generate",
    prompt,
    size: { kind: "aspect", ratio: "3:4" },
    batch: 1,
    source: "api",
    ...extra,
  });
  let id: string | null = null;
  await expect
    .poll(
      async () => {
        const sets = await api<{
          items: { jobSet: { id: string; status: string }; assets?: { id: string }[] }[];
        }>(request, token, "GET", "/api/job-sets?status=all");
        const set = sets.items.find((s) => s.jobSet.id === accepted.jobSet.id);
        id = set?.assets?.[0]?.id ?? null;
        return set?.jobSet.status;
      },
      { timeout: 20_000 },
    )
    .toBe("succeeded");
  if (!id) {
    // The run's list can lag its images: find it by its prompt instead.
    const list = await api<{ items: { id: string; prompt: string }[] }>(
      request,
      token,
      "GET",
      "/api/assets?limit=20",
    );
    id = list.items.find((item) => item.prompt === prompt)?.id ?? null;
  }
  if (!id) throw new Error("The image didn't land");
  return id as string;
}

/** A flat JPEG of this size, uploaded to the library; its id. */
async function uploadJpeg(page: Page, token: string, width: number, height: number): Promise<string> {
  const base64 = await page.evaluate(
    ([w, h]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w!;
      canvas.height = h!;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#b45a46";
      context.fillRect(0, 0, w!, h!);
      return canvas.toDataURL("image/jpeg", 0.6).split(",")[1]!;
    },
    [width, height],
  );
  const res = await page.request.post("/api/uploads", {
    headers: { [SESSION_HEADER]: token },
    multipart: { file: { name: "door.jpg", mimeType: "image/jpeg", buffer: Buffer.from(base64, "base64") } },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

/** A canvas built through the edits route, with Google's key in place. */
async function canvasOf(request: APIRequestContext, name: string, edits: Record<string, unknown>[]) {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const { id } = await api<CanvasDetail>(request, token, "POST", "/api/canvases", { name });
  const { aliases } = await api<{ aliases: Record<string, string> }>(
    request,
    token,
    "POST",
    `/api/canvases/${id}/edits`,
    { edits },
  );
  return { id, aliases, token };
}

const upload = (assetId: string) => ({
  op: "add_node",
  as: "u",
  type: "image.upload",
  position: { x: 0, y: 0 },
  params: { assetIds: [assetId] },
});

test("an Upscale node: its image and Run, the steps it's priced in, then the size it came out at", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const photo = await nb3Image(request, token, unique("still life"));
  const { id, aliases } = await canvasOf(request, "Upscale", [
    upload(photo),
    { op: "add_node", as: "x", type: "image.upscale", position: { x: 400, y: 0 }, params: { to: "8K" } },
    { op: "connect", source: "u", sourceHandle: "images", target: "x", targetHandle: "image" },
  ]);
  await page.goto(`/canvas/${id}`);
  const node = nodeOf(page, aliases.x!);
  await expect(node).toBeVisible();
  await actualSize(page);
  const card = node.locator(".of-layers");

  // Card (YcOliJxJdN): 320 × 240, the image under the scrim with Run in the middle, a port either
  // side of the image's middle.
  expect(await drawn(card)).toMatchObject({ w: 320, h: 240, radius: "14px" });
  const media = await drawn(card.locator(".of-layers-media"));
  expect(media).toMatchObject({ w: 320, h: 240, justify: "center" });
  const scrim = await drawn(card.locator(".of-layers-scrim"));
  expect(scrim.display).not.toBe("none");
  expect(scrim.h).toBe(240);
  expect(await middleBelow(page, handleOf(page, aliases.x!, "target", "image"), card)).toBeCloseTo(120, 0);
  expect(await middleBelow(page, handleOf(page, aliases.x!, "source", "images"), card)).toBeCloseTo(120, 0);
  await expect(node.getByRole("button", { name: /^Run/ })).toBeVisible();
  await shot(node, "upscale-node-ready");

  // Canvas / Inspector / Upscale (skTEoWuBgt), measured against its nodes.
  await node.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Upscale" });
  await expect(sheet).toBeVisible();
  await settled(page);
  const input = sheet.locator("div.rounded-14").first();
  expect(await drawn(input)).toMatchObject({ radius: "14px", padding: "12px 12px 12px 12px", gap: "12px" });
  await expect(input).toContainText("Image");
  await expect(input).toContainText(/From Upload, \d+ × \d+/);
  expect(await font(input.getByText("Image", { exact: true }))).toBe("13px 500");
  await expect(sheet).toContainText(
    "Only Nano Banana 3 can upscale. No prompt needed: the picture stays the same.",
  );
  await expect(sheet.getByText("Upscale to", { exact: true })).toBeVisible();
  // Upscale to: a column 8 apart, padded 4 2; the segmented row radius 10, padded 3, 4 apart.
  const group = sheet.getByRole("radiogroup", { name: "Upscale to" });
  expect(await drawn(group.locator(".."))).toMatchObject({ padding: "4px 2px 4px 2px", gap: "8px" });
  expect(await drawn(group)).toMatchObject({ radius: "10px", padding: "3px 3px 3px 3px", gap: "4px" });
  const sizes = sheet.getByRole("radio");
  await expect(sizes).toHaveText(["2K", "4K", "8K"]);
  await expect(sheet.getByRole("radio", { name: "8K" })).toBeChecked();
  const price = sheet.locator("div.rounded-14").nth(1);
  expect(await drawn(price)).toMatchObject({ radius: "14px", padding: "12px 12px 12px 12px", gap: "8px" });
  await expect(price.locator("span.text-small")).toHaveText(["To 2K first", "Then to 8K", "Total"]);
  await expect(price).toContainText("8K needs a 2K image, so this runs in two steps.");
  expect(await font(price.locator("span.text-mono-12").first())).toBe("12px 400");
  await shot(sheet, "upscale-inspector");

  // One step to 4K: one row.
  await sheet.getByRole("radio", { name: "4K" }).click();
  await expect(price.locator("span.text-small")).toHaveText(["To 4K"]);
  await sheet.getByRole("radio", { name: "8K" }).click();

  const running = page.waitForRequest(
    (r) => isPost(/\/api\/canvases\/[^/]+\/run$/)(r) && !r.postDataJSON()?.dryRun,
  );
  await sheet.getByRole("button", { name: /^Run/ }).click();
  const body = (await running).postDataJSON();
  expect(body.plan[0].calls[0]).toMatchObject({ op: "upscale", prompt: "", resolution: "8K", model: NB3 });
  await expect(node.getByText(/^8K · \d+ × \d+$/)).toBeVisible({ timeout: 20_000 });
  const status = card.locator(".of-layers-top > *").first();
  expect(await drawn(status)).toMatchObject({ h: 24, padding: "0px 10px 0px 10px", gap: "6px" });
  await shot(node, "upscale-node-done");

  // In the Add node menu, under its own description, after Layers.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add node", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Add node" });
  await expect(menu.getByText("Make an image bigger and sharper")).toBeVisible();
  await shot(menu, "add-node-menu");
});

/** An image's own size, from the library. */
async function sizeOf(request: APIRequestContext, token: string, assetId: string) {
  const { asset } = await api<{ asset: { width: number; height: number } }>(
    request,
    token,
    "GET",
    `/api/assets/${assetId}`,
  );
  return asset;
}

test("library images picked into an open canvas are checked and priced at their own size", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  // A photo already past 2K, alone in a folder of its own so the picker finds it.
  const big = await uploadJpeg(page, token, 2400, 1800);
  const { width, height } = await sizeOf(request, token, big);
  const folder = unique("Harbour");
  const { id: folderId } = await api<{ id: string }>(request, token, "POST", "/api/folders", {
    name: folder,
  });
  await api(request, token, "PUT", `/api/assets/${big}/folders/${folderId}`);
  const { id, aliases } = await canvasOf(request, "Picked", [
    { op: "add_node", as: "a", type: "image.asset", position: { x: 0, y: 0 }, params: { assetIds: [] } },
    { op: "add_node", as: "x", type: "image.upscale", position: { x: 400, y: 0 }, params: { to: "2K" } },
    { op: "connect", source: "a", sourceHandle: "images", target: "x", targetHandle: "image" },
  ]);
  await page.goto(`/canvas/${id}`);
  await expect(nodeOf(page, aliases.x!)).toBeVisible();
  await actualSize(page);

  // Picked with the canvas open: nothing reloads it, so the size comes with the pick.
  await nodeOf(page, aliases.a!).getByRole("button", { name: "Choose images" }).click();
  const dialog = page.getByRole("dialog", { name: "Choose images" });
  await dialog.getByRole("button", { name: folder }).click();
  await dialog.getByRole("button", { name: "Select image" }).click();
  await dialog.getByRole("button", { name: "Add 1 image" }).click();
  await expect(dialog).toHaveCount(0);

  const node = nodeOf(page, aliases.x!);
  await node.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Upscale" });
  await expect(sheet).toBeVisible();
  // Its own size, written as the card writes it, never a thumbnail's.
  await expect(sheet).toContainText(`From Assets, ${width} × ${height}`);
  const large = `This image is already ${width} × ${height}. Pick a size above 2K.`;
  await expect(sheet.getByRole("note")).toHaveText(large);
  await expect(node).toContainText(large);
  await expect(sheet.getByRole("button", { name: /^Run/ })).toBeDisabled();
  await shot(sheet, "upscale-picked-blocked");

  await sheet.getByRole("radio", { name: "8K" }).click();
  await expect(sheet.getByRole("note")).toHaveCount(0);
  await expect(sheet).toContainText(`${width} × ${height} to `);
  await expect(sheet.getByRole("button", { name: /^Run/ })).toBeEnabled();
});

test("an Upscale node with several images waits while any can't go, and says which", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const small = await nb3Image(request, token, unique("orchard"));
  const big = await uploadJpeg(page, token, 2400, 1800);
  const [one, two] = [await sizeOf(request, token, small), await sizeOf(request, token, big)];
  const { id, aliases } = await canvasOf(request, "Two to upscale", [
    { ...upload(small), params: { assetIds: [small, big] } },
    { op: "add_node", as: "x", type: "image.upscale", position: { x: 400, y: 0 }, params: { to: "2K" } },
    { op: "connect", source: "u", sourceHandle: "images", target: "x", targetHandle: "image" },
  ]);
  await page.goto(`/canvas/${id}`);
  const node = nodeOf(page, aliases.x!);
  await expect(node).toBeVisible();
  await actualSize(page);
  await node.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Upscale" });
  await expect(sheet).toContainText("From Upload, 2 images");
  const which = `Image 2 of 2 is already ${two.width} × ${two.height}. Pick a size above 2K.`;
  await expect(sheet.getByRole("note")).toHaveText(which);
  await expect(node).toContainText(which);
  await expect(sheet.getByRole("button", { name: /^Run/ })).toBeDisabled();
  await shot(sheet, "upscale-two-blocked");

  // Above both: priced together, each one's sizes under it.
  await sheet.getByRole("radio", { name: "8K" }).click();
  await expect(sheet.getByRole("note")).toHaveCount(0);
  const price = sheet.locator("div.rounded-14").nth(1);
  await expect(price.locator("span.text-small")).toHaveText(["To 8K, 2 images"]);
  await expect(price).toContainText(`${one.width} × ${one.height} to `);
  await expect(price).toContainText(`${two.width} × ${two.height} to `);
  await shot(sheet, "upscale-two-priced");
  const running = page.waitForRequest(
    (r) => isPost(/\/api\/canvases\/[^/]+\/run$/)(r) && !r.postDataJSON()?.dryRun,
  );
  await sheet.getByRole("button", { name: /^Run/ }).click();
  const body = (await running).postDataJSON();
  expect(body.plan[0].inputs[0].values.map((v: { assetId: string }) => v.assetId)).toEqual([small, big]);
});

test("a Layers node on Nano Banana 3 counts the background and names it", async ({ page, request }) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const photo = await nb3Image(request, token, unique("vases to split"));
  const { id, aliases } = await canvasOf(request, "Layers", [
    upload(photo),
    { op: "add_node", as: "l", type: "image.layers", position: { x: 400, y: 0 }, params: { model: NB3 } },
    { op: "connect", source: "u", sourceHandle: "images", target: "l", targetHandle: "image" },
  ]);
  await page.goto(`/canvas/${id}`);
  const node = nodeOf(page, aliases.l!);
  await expect(node).toBeVisible();
  await actualSize(page);
  await node.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Layers" });
  // The Layers row (dO9QETCGPk): its label 13/500, then the stepper at 4.
  const label = sheet.locator("span.text-small", { hasText: /^Layers$/ });
  await expect(label).toBeVisible();
  expect(await font(label)).toBe("13px 500");
  await expect(sheet).toContainText(
    "Background included. Nano Banana 3 makes 3 to 6 and may return one more or one fewer.",
  );
  await expect(sheet).toContainText("Each layer");
  await expect(sheet).toContainText("You pay for each layer Google returns.");
  await shot(sheet, "layers-inspector-nb3");
  await sheet.getByRole("button", { name: /^Run/ }).click();
  await expect(node.getByText(/^\d+ layers and a background$/)).toBeVisible({ timeout: 20_000 });
  const rows = node.locator(".of-layers-row .truncate.font-medium");
  await expect(rows.last()).toHaveText("Background");
  await expect(rows.first()).toHaveText(/^Layer \d+$/);
  await shot(node, "layers-node-nb3");
});

test("an Edit node with no model runs on Nano Banana 3, and a photo past its limits goes elsewhere", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  await page.goto("/canvas");
  const big = await uploadJpeg(page, token, 2400, 3200);
  const { id, aliases } = await canvasOf(request, "Doors", [
    upload(big),
    {
      op: "add_node",
      as: "e",
      type: "image.edit",
      position: { x: 400, y: 0 },
      params: { prompt: "a red door" },
    },
    { op: "connect", source: "u", sourceHandle: "images", target: "e", targetHandle: "image" },
  ]);
  await page.goto(`/canvas/${id}`);
  const edit = nodeOf(page, aliases.e!);
  await expect(edit).toBeVisible();
  // Only Google's key: Nano Banana 3 stays and says why, in the node and its settings.
  await expect(edit).toContainText("Too big for Nano Banana 3", { timeout: 10_000 });
  await edit.dblclick({ position: { x: 160, y: 40 } });
  const settings = page.getByRole("complementary", { name: "Edit" });
  await expect(settings).toContainText("Nano Banana 3");
  await expect(settings).toContainText("This one is 2400 × 3200.");
  await shot(page, "edit-node-too-big");

  // With OpenAI's key too, the same node runs on the other model that takes a mask.
  await api(request, token, "PUT", "/api/settings/keys/openai", {
    apiKey: "sk-fake-0123456789abcdefghijklmnop",
  });
  await page.reload();
  await expect(nodeOf(page, aliases.e!)).toBeVisible();
  await expect(nodeOf(page, aliases.e!)).not.toContainText("Too big for Nano Banana 3");
  await nodeOf(page, aliases.e!).dblclick({ position: { x: 160, y: 40 } });
  await expect(page.getByRole("complementary", { name: "Edit" })).toContainText("GPT Image");
});

test("a Generate node's Advanced: the model's own settings, sent with the run", async ({ page, request }) => {
  const { id, aliases } = await canvasOf(request, "Poster", [
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 0, y: 0 },
      params: { model: NB3, prompt: unique("OPEN DAILY poster") },
    },
  ]);
  await page.goto(`/canvas/${id}`);
  const node = nodeOf(page, aliases.g!);
  await expect(node).toBeVisible();
  await actualSize(page);
  await node.dblclick({ position: { x: 160, y: 200 } });
  const sheet = page.getByRole("complementary", { name: "Generate" });
  // Its sizes go to 8K, as in the composer.
  await sheet.getByRole("combobox", { name: "Resolution" }).click();
  await expect(page.getByRole("option", { name: "8K" })).toBeVisible();
  await page.keyboard.press("Escape");
  await sheet.getByRole("button", { name: /^Advanced/ }).click();
  await expect(sheet.getByText("Thinking", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Transparent background")).toBeVisible();
  const thinking = sheet
    .getByRole("radiogroup")
    .filter({ has: page.getByRole("radio", { name: "Minimal" }) });
  // Medium picked first, so an SVG has a stored level of its own to override.
  await thinking.getByRole("radio", { name: "Medium" }).click();
  await expect(thinking.getByRole("radio", { name: "Medium" })).toBeChecked();
  await sheet.getByRole("combobox", { name: "File type" }).click();
  await page.getByRole("option", { name: /SVG/ }).click();
  // An SVG always thinks at High: shown picked and locked, whatever was set before.
  await expect(thinking.getByRole("radio", { name: "High" })).toBeChecked();
  await expect(thinking.getByRole("radio", { name: "Medium" })).not.toBeChecked();
  await expect(sheet).toContainText("SVG files always think at High.");
  await expect(sheet.getByRole("button", { name: /^Advanced/ })).toContainText("1");
  await shot(sheet, "generate-advanced");
  const running = page.waitForRequest(
    (r) => isPost(/\/api\/canvases\/[^/]+\/run$/)(r) && !r.postDataJSON()?.dryRun,
  );
  await sheet.getByRole("button", { name: /^Run/ }).click();
  const body = (await running).postDataJSON();
  expect(body.plan[0].calls[0].providerOptions).toEqual({ fileType: "svg" });
});

test("a canvas archive carries an image's SVG beside it", async ({ request }) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const poster = await nb3Image(request, token, unique("OPEN DAILY"), {
    providerOptions: { fileType: "svg" },
  });
  const { id } = await canvasOf(request, "Posters", [upload(poster)]);
  const res = await request.get(`/api/canvases/${id}/export`, { headers: { [SESSION_HEADER]: token } });
  expect(res.ok()).toBe(true);
  // A stored zip: names and the SVG's own text read as they are.
  const zip = (await res.body()).toString("latin1");
  expect(zip).toContain(`assets/${poster}.layered.svg`);
  expect(zip).toContain(`"svg": "assets/${poster}.layered.svg"`);
  expect(zip).toContain("<svg");
});
