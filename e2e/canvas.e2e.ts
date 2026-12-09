import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import type { CanvasDetail, CanvasTemplate } from "../packages/core/src/schemas/canvas.ts";
import {
  api,
  FAKE_KEY,
  libraryRoot,
  makeImage,
  makeVideo,
  queryDb,
  SESSION_HEADER,
  sessionToken,
} from "./support";

// M4 on fake models: a template runs end to end, a second Run all with nothing changed makes no
// new images, a reload keeps the graph, and an uploaded photo reaches the model as a reference.

const generators = (page: Page) => page.locator(".react-flow__node-image\\.generate");
const runAll = (page: Page) => page.getByRole("button", { name: /^Run all/ });

/** Jobs this canvas made, so other tests running beside it don't count. */
const countJobs = (home: string, canvasId: string) =>
  queryDb<{ n: number }>(
    home,
    "select count(*) as n from jobs join job_sets on job_sets.id = jobs.job_set_id where job_sets.canvas_id = ?",
    canvasId,
  )[0]!.n;

const canvasIdOf = (page: Page) => new URL(page.url()).pathname.split("/").pop()!;

/** The editor's own pane: the card picture is drawn off screen from the same canvas. */
const pane = (page: Page) => page.locator(".of-canvas:not(.of-capture)");

/** The canvas's save count, as the server has it. */
const graphVersion = async (request: APIRequestContext, token: string, canvasId: string) =>
  (await api<CanvasDetail>(request, token, "GET", `/api/canvases/${canvasId}`)).graphVersion;

/** Long enough for autosave to have sent anything it was going to: its slowest wait is 2 s. */
const SETTLE_MS = 3_000;

/**
 * A small PNG drawn by the page itself, so the suite ships no image files. One pixel differs every
 * time, so a retry on the same server never meets the last attempt's image.
 */
async function pngBytes(page: Page, width = 120, height = 80): Promise<Buffer> {
  const bytes = await page.evaluate(
    async ({ seed, width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const g = canvas.getContext("2d")!;
      const gradient = g.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, "#e0703a");
      gradient.addColorStop(1, "#3a70e0");
      g.fillStyle = gradient;
      g.fillRect(0, 0, width, height);
      g.fillStyle = `#${(seed % 0xffffff).toString(16).padStart(6, "0")}`;
      g.fillRect(0, 0, 1, 1);
      const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/png"));
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    },
    { seed: Date.now() + Math.floor(Math.random() * 1000), width, height },
  );
  return Buffer.from(bytes);
}

async function useTemplate(page: Page, name: string) {
  await page.goto("/canvas?tab=templates");
  await page.getByRole("button", { name: `Use template: ${name}` }).click();
  await expect(page).toHaveURL(/\/canvas\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(page.getByRole("button", { name: "Canvas menu" })).toHaveText(name);
}

/**
 * Run all, then waits for the run to end. More than one node asks first: the preview's heading is
 * checked and its Run pressed. One node runs straight away.
 */
async function runEverything(page: Page, heading: RegExp | null) {
  await runAll(page).click();
  if (heading) {
    const preview = page.getByRole("dialog");
    await expect(preview.getByRole("heading")).toHaveText(heading);
    await preview.getByRole("button", { name: /^Run/ }).click();
  }
  // The canvas's own Stop: each running card has one too, named for its node.
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  await expect(stop).toBeHidden({ timeout: 30_000 });
}

/** The images a node made, not the reference thumbnails above its prompt (.of-card-refs). */
async function expectImages(node: Locator, count: number) {
  const made = node.locator("img:not(.of-card-refs img)");
  await expect(made).toHaveCount(count, { timeout: 15_000 });
  for (const img of await made.all()) {
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  }
}

test.beforeEach(async ({ request }) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
});

test("a template runs, runs again for free, and survives a reload", async ({ page, request }) => {
  const home = await libraryRoot(request, await sessionToken(request));
  await useTemplate(page, "Storyboard");

  // The template opens fitted to its nodes, whatever the screen.
  const nodes = page.locator(".react-flow__node");
  await expect(nodes).toHaveCount(7);
  await expect(generators(page)).toHaveCount(4);
  for (const node of await nodes.all()) await expect(node).toBeInViewport({ ratio: 0.99 });

  const canvasId = canvasIdOf(page);
  expect(countJobs(home, canvasId)).toBe(0);
  await runEverything(page, /^Run 4 nodes · 4 images$/);
  for (const node of await generators(page).all()) await expectImages(node, 1);
  expect(countJobs(home, canvasId)).toBe(4);

  // Nothing changed, so nothing runs: no preview to confirm, no new jobs, every node up to date.
  await runAll(page).click();
  await expect(page.getByText("Up to date")).toHaveCount(4);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(countJobs(home, canvasId)).toBe(4);

  // A changed prompt makes the nodes below it stale, and only those.
  const prompt = page.getByRole("textbox", { name: "Prompt text" });
  await prompt.fill("A lighthouse keeper's first night on the island.");
  await expect(page.getByText("Inputs changed")).toHaveCount(4);
  await page.keyboard.press("Escape");
  await prompt.blur();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(prompt).toHaveValue("A lighthouse keeper's last night on the island.");
  await expect(page.getByText("Inputs changed")).toHaveCount(0);

  // The graph and its images come back from the server after a reload.
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await page.reload();
  await expect(nodes).toHaveCount(7);
  await expect(page.getByRole("button", { name: "Canvas menu" })).toHaveText("Storyboard");
  for (const node of await generators(page).all()) await expectImages(node, 1);
  await expect(prompt).toHaveValue("A lighthouse keeper's last night on the island.");
});

test("opening a canvas saves nothing, on a screen of any density", async ({ page, request }) => {
  const token = await sessionToken(request);
  await page.goto("/canvas");
  // Nearly 16:9, so a thumbnail's rounding gives a slightly different card than the image itself,
  // and a different one again at 2x.
  const upload = await request.post("/api/uploads", {
    headers: { [SESSION_HEADER]: token },
    multipart: { file: { name: "wide.png", mimeType: "image/png", buffer: await pngBytes(page, 1000, 563) } },
  });
  const { asset } = (await upload.json()) as { asset: { id: string } };
  const { id } = await api<CanvasDetail>(request, token, "POST", "/api/canvases", { name: "Reopen" });
  const { graph, graphVersion: version } = await api<CanvasDetail>(
    request,
    token,
    "GET",
    `/api/canvases/${id}`,
  );
  // A card saved at its image's exact box: 320 wide, 320 × 563 ÷ 1000 tall.
  graph.nodes.push({
    id: "n_card",
    type: "image.generate",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    size: { w: 320, h: 180.16 },
    parentId: null,
    collapsed: false,
    title: null,
    params: { prompt: "A harbor at dawn", size: { kind: "aspect", ratio: "16:9" } },
    presetLocks: [],
    result: {
      state: "done",
      assetIds: [asset.id],
      jobSetId: null,
      jobSetIds: [],
      outputs: [{ assetId: asset.id }],
      fingerprint: null,
      costUsd: null,
      ranAt: null,
      error: null,
    },
  });
  await api(request, token, "PATCH", `/api/canvases/${id}`, { graph, graphVersion: version });
  const saved = await graphVersion(request, token, id);

  const open = async (target: Page) => {
    await target.goto(`/canvas/${id}`);
    const card = pane(target).locator('.react-flow__node[data-id="n_card"]');
    await expectImages(card, 1);
    // The card takes the image's own shape, drawn at whole pixels (flow/adapter.ts): within half a
    // pixel of 180.16, and saved as it was.
    expect(await card.evaluate((el) => Number.parseFloat((el as HTMLElement).style.height))).toBeCloseTo(
      180.16,
      0,
    );
    await target.waitForTimeout(SETTLE_MS);
    expect(await graphVersion(request, token, id)).toBe(saved);
  };
  await open(page);
  const dense = await page
    .context()
    .browser()!
    .newContext({
      baseURL: test.info().project.use.baseURL,
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
  try {
    await open(await dense.newPage());
  } finally {
    await dense.close();
  }
});

test("dragging from a port to empty canvas adds a node that fits, already connected", async ({ page }) => {
  await page.goto("/canvas");
  await page.getByRole("button", { name: "New canvas" }).first().click();
  await expect(page).toHaveURL(/\/canvas\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await page.getByText("Write what you want to make").click();
  await page.getByRole("textbox", { name: "Prompt text" }).fill("A red fox in fresh snow");

  const port = page.locator('.react-flow__node-prompt .react-flow__handle.source[data-handleid="text"]');
  const box = (await port.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 20, { steps: 5 });
  await page.mouse.move(box.x + 240, box.y + 40, { steps: 10 });
  await page.mouse.up();

  // Dropped on empty canvas: the menu leads with what takes text.
  const menu = page.getByRole("dialog", { name: "Add node" });
  await expect(menu.getByText("Connects here")).toBeVisible();
  await menu.getByText("Make images from a prompt").click();

  await expect(generators(page)).toHaveCount(1);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);
  // The card shows the start of the prompt coming in, with Run beside it.
  await expect(generators(page).getByText("A red fox in fresh snow")).toBeVisible();
  await expect(generators(page).getByRole("button", { name: /^Run / })).toBeVisible();
});

/** A canvas with these nodes and links, opened in the editor. */
async function openWith(
  page: Page,
  request: APIRequestContext,
  nodes: { id: string; type: string; x: number; y: number; params?: Record<string, unknown> }[],
  edges: CanvasDetail["graph"]["edges"] = [],
) {
  const token = await sessionToken(request);
  const made = await api<CanvasDetail>(request, token, "POST", "/api/canvases", { name: "Links" });
  const graph = {
    ...made.graph,
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type,
      typeVersion: 1,
      position: { x: n.x, y: n.y },
      ...(n.type === "prompt" && { size: { w: 296, h: 151 } }),
      parentId: null,
      collapsed: false,
      title: null,
      params: n.params ?? {},
      presetLocks: [],
      result: null,
    })),
    edges,
  };
  await api(request, token, "PATCH", `/api/canvases/${made.id}`, { graph, graphVersion: made.graphVersion });
  await page.goto(`/canvas/${made.id}`);
  await expect(pane(page).locator(".react-flow__node")).toHaveCount(nodes.length);
  // Links draw once their nodes are measured, a moment after the nodes: wait for them too.
  await expect(pane(page).locator(".react-flow__edge-interaction")).toHaveCount(edges.length);
}

const centreOf = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

async function dragBetween(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 8 });
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

test("a link's × removes it, on hover and while it's selected", async ({ page, request }) => {
  const link = {
    id: "e_1",
    source: "p",
    sourceHandle: "text",
    target: "g",
    targetHandle: "prompt",
    kind: "data" as const,
  };
  const nodes = [
    { id: "p", type: "prompt", x: 200, y: 200, params: { text: "A red fox" } },
    { id: "g", type: "image.generate", x: 760, y: 200 },
  ];
  const links = pane(page).locator(".react-flow__edge");
  const midpoint = () =>
    page.evaluate(() => {
      const path = document.querySelector(
        ".of-canvas:not(.of-capture) .react-flow__edge-interaction",
      ) as SVGPathElement;
      const at = path.getPointAtLength(path.getTotalLength() / 2);
      const m = path.getScreenCTM()!;
      return { x: at.x * m.a + m.e, y: at.y * m.d + m.f };
    });
  const remove = page.getByRole("button", { name: "Delete" });

  await openWith(page, request, nodes, [link]);
  const mid = await midpoint();
  await page.mouse.move(mid.x, mid.y, { steps: 4 });
  await remove.click();
  await expect(links).toHaveCount(0);

  // Selected, the link stays under the nodes, so it never covers a port's circle; the × sits above
  // it all, and stays without hover.
  await openWith(page, request, nodes, [link]);
  const again = await midpoint();
  await page.mouse.click(again.x + 40, again.y + 10);
  await page.mouse.move(40, 800);
  await expect(pane(page).locator(".react-flow__edge.selected")).toHaveCount(1);
  for (const [id, handle, side] of [
    ["p", "text", "source"],
    ["g", "prompt", "target"],
  ] as const) {
    const at = await centreOf(
      pane(page).locator(`.react-flow__handle.${side}[data-nodeid="${id}"][data-handleid="${handle}"]`),
    );
    const top = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".react-flow__handle"),
      at,
    );
    expect(top, `the ${handle} port on ${id} is on top of its link`).toBe(true);
  }
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(links).toHaveCount(0);
});

test("⇧-click on a Prompt's words picks the node instead of typing into it", async ({ page, request }) => {
  await openWith(page, request, [
    { id: "p", type: "prompt", x: 200, y: 200, params: { text: "A red fox" } },
    { id: "q", type: "prompt", x: 200, y: 460, params: { text: "Soft morning light" } },
    { id: "g", type: "image.generate", x: 760, y: 200 },
  ]);
  const node = (id: string) => pane(page).locator(`.react-flow__node[data-id="${id}"]`);
  const words = node("p").locator("textarea");
  const selected = pane(page).locator(".react-flow__node.selected");

  await node("g").click({ position: { x: 160, y: 40 } });
  await expect(selected).toHaveCount(1);
  await words.click({ modifiers: ["Shift"] });
  await expect(node("p")).toHaveClass(/selected/);
  await expect(selected).toHaveCount(2);
  await expect(words).not.toBeFocused();
  await expect(words).toHaveValue("A red fox");
  // Again: it leaves the selection.
  await words.click({ modifiers: ["Shift"] });
  await expect(node("p")).not.toHaveClass(/selected/);
  await expect(selected).toHaveCount(1);

  // A plain click still goes into the words, and ⇧-click there then selects text as usual.
  await words.click();
  await expect(words).toBeFocused();
  await words.click({ modifiers: ["Shift"] });
  await expect(words).toBeFocused();

  // Typing in one Prompt, ⇧-click on another's words adds that node; the typing stops there.
  await words.pressSequentially(" at dusk");
  const other = node("q").locator("textarea");
  await other.click({ modifiers: ["Shift"] });
  await expect(node("p")).toHaveClass(/selected/);
  await expect(node("q")).toHaveClass(/selected/);
  await expect(other).not.toBeFocused();
  await expect(words).not.toBeFocused();
});

test("with several nodes selected, a link dragged from one of their ports connects them all", async ({
  page,
  request,
}) => {
  await openWith(page, request, [
    { id: "u1", type: "image.upload", x: 300, y: 120 },
    { id: "u2", type: "image.upload", x: 300, y: 380 },
    { id: "p1", type: "prompt", x: 300, y: 620, params: { text: "A red fox" } },
    { id: "p2", type: "prompt", x: 300, y: 800, params: { text: "In fresh snow" } },
    { id: "g", type: "image.generate", x: 900, y: 240 },
  ]);
  const node = (id: string) => pane(page).locator(`.react-flow__node[data-id="${id}"]`);
  const port = (id: string, handle: string, side: "source" | "target") =>
    pane(page).locator(`.react-flow__handle.${side}[data-nodeid="${id}"][data-handleid="${handle}"]`);

  // A box selection: React Flow puts a group-drag box over the selection, which must not cover its ports.
  const first = (await node("u1").boundingBox())!;
  const last = (await node("p2").boundingBox())!;
  await dragBetween(
    page,
    { x: first.x - 30, y: first.y - 30 },
    { x: last.x + last.width + 20, y: last.y + last.height + 20 },
  );
  await expect(pane(page).locator(".react-flow__node.selected")).toHaveCount(4);

  // While it's dragged, every selected node draws its own pending line to the cursor.
  const from = await centreOf(port("u2", "images", "source"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 120, from.y - 40, { steps: 6 });
  await expect(pane(page).locator(".react-flow__connectionline path.of-pending")).toHaveCount(4);
  const to = await centreOf(port("g", "input_images", "target"));
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  // Both images into Reference images, the first prompt into Prompt; the second has nowhere to go.
  await expect(pane(page).locator(".react-flow__edge")).toHaveCount(3);
  await expect(pane(page).locator('.react-flow__edge[aria-label="Upload to Generate"]')).toHaveCount(2);
  await expect(pane(page).locator('.react-flow__edge[aria-label="Prompt to Generate"]')).toHaveCount(1);
  await expect(page.getByText("1 node didn't connect: Prompt takes one link.")).toBeVisible();

  // One undo takes them all back.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect(pane(page).locator(".react-flow__edge")).toHaveCount(0);

  // Dropped on the card's body instead of a port, the group connects the same way.
  const card = (await node("g").boundingBox())!;
  await dragBetween(page, await centreOf(port("u2", "images", "source")), {
    x: card.x + card.width / 2,
    y: card.y + card.height * 0.3,
  });
  await expect(pane(page).locator('.react-flow__edge[aria-label="Upload to Generate"]')).toHaveCount(2);
  await expect(pane(page).locator('.react-flow__edge[aria-label="Prompt to Generate"]')).toHaveCount(1);
});

test("a link dropped on a card goes to the port that fits, or says why it can't", async ({
  page,
  request,
}) => {
  await openWith(page, request, [
    { id: "p", type: "prompt", x: 200, y: 200, params: { text: "A red fox" } },
    { id: "u", type: "image.upload", x: 200, y: 480 },
    { id: "g", type: "image.generate", x: 800, y: 200 },
  ]);
  const node = (id: string) => pane(page).locator(`.react-flow__node[data-id="${id}"]`);
  const port = (id: string, handle: string, side: "source" | "target") =>
    pane(page).locator(`.react-flow__handle.${side}[data-nodeid="${id}"][data-handleid="${handle}"]`);
  const card = (await node("g").boundingBox())!;
  const body = { x: card.x + card.width / 2, y: card.y + card.height * 0.3 };

  // Over the card, off its ports: the port it would use is filled and the card gets a dashed ring.
  const from = await centreOf(port("p", "text", "source"));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + body.x) / 2, (from.y + body.y) / 2, { steps: 6 });
  await page.mouse.move(body.x, body.y, { steps: 6 });
  await expect(pane(page).locator(".of-port-target")).toHaveAttribute("data-handleid", "prompt");
  await expect(node("g").locator("[data-drop-target]")).toHaveCount(1);
  await page.mouse.up();
  await expect(pane(page).locator('.react-flow__edge[aria-label="Prompt to Generate"]')).toHaveCount(1);

  // Images onto the Prompt card, which takes only text: nothing connects, and the toast says why.
  const prompt = (await node("p").boundingBox())!;
  await dragBetween(page, await centreOf(port("u", "images", "source")), {
    x: prompt.x + prompt.width / 2,
    y: prompt.y + prompt.height / 2,
  });
  await expect(page.getByText("An image can't go into a text input on Prompt.")).toBeVisible();
  await expect(pane(page).locator(".react-flow__edge")).toHaveCount(1);
});

test("an uploaded photo lands in the library and reaches the model", async ({ page, request }) => {
  const token = await sessionToken(request);
  const home = await libraryRoot(request, token);
  await page.goto("/canvas");
  const bytes = await pngBytes(page);

  // The route on its own: the type comes from the bytes, and the same file twice is one image.
  const first = await request.post("/api/uploads", {
    headers: { [SESSION_HEADER]: token },
    multipart: { file: { name: "not-really.jpg", mimeType: "image/jpeg", buffer: bytes } },
  });
  expect(first.status()).toBe(201);
  const uploaded = (await first.json()) as { asset: { id: string; mime: string }; duplicate: boolean };
  expect(uploaded.asset.mime).toBe("image/png");
  expect(uploaded.duplicate).toBe(false);
  const again = await request.post("/api/uploads", {
    headers: { [SESSION_HEADER]: token },
    multipart: { file: { name: "copy.png", mimeType: "image/png", buffer: bytes } },
  });
  expect(again.status()).toBe(200);
  expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);

  // Through the canvas: the reference template, a photo chosen from this computer, then a run.
  await useTemplate(page, "Start from a reference");
  const upload = page.locator(".react-flow__node-image\\.upload");
  const chooser = page.waitForEvent("filechooser");
  await upload.getByRole("button", { name: "Choose files" }).click();
  await (await chooser).setFiles({ name: "reference.png", mimeType: "image/png", buffer: bytes });
  await expect(upload.getByText("1 image")).toBeVisible();
  await expectImages(upload, 1);

  await runEverything(page, null);
  await expectImages(generators(page), 1);

  // This canvas's own run: tests beside this one make job sets of their own.
  const [set] = queryDb<{ request_json: string }>(
    home,
    "select request_json from job_sets where source = 'canvas' and canvas_id = ? order by created_at desc limit 1",
    canvasIdOf(page),
  );
  const references = (JSON.parse(set!.request_json) as { references?: { assetId: string }[] }).references;
  expect(references?.map((r) => r.assetId)).toEqual([uploaded.asset.id]);
});

test("a node's price follows its company's speed, and says Standard for a model without it", async ({
  page,
  request,
}) => {
  // Every Google model has Batch, so the model without it is OpenAI's GPT Image 2.5 Flare, with
  // OpenAI at Batch too.
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/openai", { apiKey: FAKE_KEY });
  await api(request, token, "PATCH", "/api/providers/google/settings", { values: { speed: "batch" } });
  await api(request, token, "PATCH", "/api/providers/openai/settings", { values: { speed: "batch" } });
  try {
    await useTemplate(page, "Start from a reference");
    await generators(page).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const drawer = page.getByRole("complementary");
    const model = drawer.getByRole("combobox", { name: "Model" });
    const run = drawer.getByRole("button", { name: /^Run/ });

    // Flare has no Batch: its Standard price, with a plain note under Run.
    await model.click();
    await page.getByRole("option", { name: "GPT Image 2.5 Flare", exact: true }).click();
    await expect(drawer.getByText("Standard for this model")).toBeVisible();
    await run.hover();
    await expect(page.getByRole("tooltip")).toContainText(
      "GPT Image 2.5 Flare has no Batch, so it runs at Standard.",
    );

    // Nano Banana Pro has it: half its 1K price, to the cent, the speed named, and no note.
    await model.click();
    await page.getByRole("option", { name: "Nano Banana Pro", exact: true }).click();
    await expect(run).toContainText("$0.07");
    await expect(drawer.getByText("Standard for this model")).toHaveCount(0);
    await run.hover();
    await expect(page.getByRole("tooltip")).toContainText("Speed: Batch.");
  } finally {
    await api(request, token, "PATCH", "/api/providers/google/settings", { values: { speed: "standard" } });
    await api(request, token, "PATCH", "/api/providers/openai/settings", { values: { speed: "standard" } });
    await request.delete("/api/settings/keys/openai", { headers: { [SESSION_HEADER]: token } });
  }
});

test("a node at Batch waits at Google, and its finish toast keeps to the canvas", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PATCH", "/api/providers/google/settings", { values: { speed: "batch" } });
  try {
    await useTemplate(page, "Storyboard");
    const canvasId = canvasIdOf(page);
    const node = generators(page).first();
    await node.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("complementary").getByRole("button", { name: /^Run/ }).click();

    // The Image tab's Batch words, not a running timer, while Google has it.
    await expect(node.getByText("Waiting at Google")).toBeVisible({ timeout: 15_000 });
    await expect(node.getByText("Usually done within a few hours")).toBeVisible();
    await expectImages(node, 1);

    // The node already shows the image, so the toast offers no Show that would leave the canvas.
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Your batch is ready" });
    await expect(toast).toHaveCount(1);
    await expect(toast.getByRole("button", { name: "Show" })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/canvas/${canvasId}$`));

    // Anywhere else, Show brings you back to the canvas rather than to the Image feed.
    const next = generators(page).nth(1);
    await next.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("complementary").getByRole("button", { name: /^Run/ }).click();
    await expect(next.getByText("Waiting at Google")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Openfield menu" }).click();
    await page.getByRole("menuitem", { name: "All canvases" }).click();
    await expect(page).toHaveURL(/\/canvas$/);
    await page
      .locator("[data-sonner-toast]")
      .getByRole("button", { name: "Show" })
      .click({ timeout: 15_000 });
    await expect(page).toHaveURL(new RegExp(`/canvas/${canvasId}$`));
    await expectImages(generators(page).nth(1), 1);
  } finally {
    await api(request, token, "PATCH", "/api/providers/google/settings", { values: { speed: "standard" } });
  }
});

test("links into a generating card pulse, and a stop says Canceled on the card", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const templates = await api<CanvasTemplate[]>(request, token, "GET", "/api/canvas-templates");
  const template = templates.find((t) => t.name === "Start from a reference")!;
  const { id } = await api<CanvasDetail>(request, token, "POST", "/api/canvases", {
    templateId: template.id,
  });
  const { graph, graphVersion: version } = await api<CanvasDetail>(
    request,
    token,
    "GET",
    `/api/canvases/${id}`,
  );
  // A fake call slow enough to watch, and a node that reads from the card, for a link out of it.
  const prompt = graph.nodes.find((n) => n.id === "n_prompt")!;
  prompt.params = { ...prompt.params, text: "#fake:slow A red fox in fresh snow" };
  graph.nodes.push({
    id: "n_vary",
    type: "image.variations",
    typeVersion: 1,
    position: { x: 900, y: 0 },
    parentId: null,
    collapsed: false,
    title: null,
    params: {},
    presetLocks: [],
    result: null,
  });
  graph.edges.push({
    id: "e_out",
    source: "n_generate",
    sourceHandle: "images",
    target: "n_vary",
    targetHandle: "image",
    kind: "data",
  });
  await api(request, token, "PATCH", `/api/canvases/${id}`, { graph, graphVersion: version });
  await page.goto(`/canvas/${id}`);

  const card = pane(page).locator('.react-flow__node[data-id="n_generate"]');
  const line = (edge: string) => pane(page).locator(`.react-flow__edge[data-id="${edge}"] path.of-edge`);
  const pulse = (edge: string) => pane(page).locator(`.react-flow__edge[data-id="${edge}"] .of-pulse-core`);
  await card.getByRole("button", { name: /^Run / }).click();
  await expect(card.locator('.of-card[data-phase="generating"]')).toBeVisible({ timeout: 15_000 });

  // Every link into the generating card pulses; the link out of it stays still.
  for (const edge of ["e_prompt", "e_reference"]) {
    await expect(line(edge)).toHaveAttribute("data-link", "active");
    await expect(pulse(edge)).toHaveCount(1);
  }
  await expect(line("e_out")).toHaveAttribute("data-link", "idle");
  await expect(pulse("e_out")).toHaveCount(0);

  // Its own Stop: the links go still, and the card says so, with Run again (design znre4).
  await card.hover();
  await card.getByRole("button", { name: /^Stop / }).click();
  await expect(card.locator('.of-card[data-phase="canceled"]')).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText("You may still be charged for work that already started.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Run again" })).toBeVisible();
  for (const edge of ["e_prompt", "e_reference"]) {
    await expect(line(edge)).toHaveAttribute("data-link", "idle");
    await expect(pulse(edge)).toHaveCount(0);
  }
});

/** A canvas built through the edits route, opened. Returns the node ids by alias. */
async function buildCanvas(page: Page, request: APIRequestContext, name: string, edits: unknown[]) {
  const token = await sessionToken(request);
  const { id } = await api<CanvasDetail>(request, token, "POST", "/api/canvases", { name });
  const { aliases } = await api<{ aliases: Record<string, string> }>(
    request,
    token,
    "POST",
    `/api/canvases/${id}/edits`,
    { edits },
  );
  await page.goto(`/canvas/${id}`);
  return { id, aliases, home: await libraryRoot(request, token) };
}

test("a Generate card fed by Variations gets every one of its images", async ({ page, request }) => {
  const model = "google:gemini-3.1-flash-image";
  const { id, aliases, home } = await buildCanvas(page, request, "Every take", [
    {
      op: "add_node",
      as: "words",
      type: "prompt",
      position: { x: 0, y: 0 },
      params: { text: "a lighthouse" },
    },
    {
      op: "add_node",
      as: "takes",
      type: "image.variations",
      position: { x: 400, y: 0 },
      params: { model, count: 4 },
    },
    { op: "connect", source: "words", target: "takes" },
    {
      op: "add_node",
      as: "card",
      type: "image.generate",
      position: { x: 800, y: 0 },
      params: { model, prompt: "in watercolour" },
    },
    { op: "connect", source: "takes", target: "card" },
  ]);
  await runEverything(page, /^Run 2 nodes · 5 images$/);
  const references = () =>
    queryDb<{ n: number }>(
      home,
      "select json_array_length(json_extract(request_json, '$.references')) as n from job_sets where canvas_id = ? and canvas_node_id = ? order by created_at",
      id,
      aliases.card!,
    ).map((row) => row.n);
  expect(references()).toEqual([4]);

  // Run again on the card alone: Variations is left out, and its four images still go in.
  const card = pane(page).locator(`.react-flow__node[data-id="${aliases.card}"]`);
  await card.hover();
  await card.getByRole("button", { name: /^Run / }).click({ modifiers: ["Alt"] });
  await expect.poll(references, { timeout: 30_000 }).toEqual([4, 4]);
});

test("Variations on a model with seeds is up to date after a run, and ⌥ makes new takes", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/higgsfield", {
    apiKey: "hf-e2e-id:hf-e2e-secret-0000",
  });
  const { id, aliases, home } = await buildCanvas(page, request, "Seeded takes", [
    { op: "add_node", as: "words", type: "prompt", position: { x: 0, y: 0 }, params: { text: "a portrait" } },
    {
      op: "add_node",
      as: "takes",
      type: "image.variations",
      position: { x: 400, y: 0 },
      params: { model: "higgsfield:soul", count: 2 },
    },
    { op: "connect", source: "words", target: "takes" },
  ]);
  await runEverything(page, null);
  expect(countJobs(home, id)).toBe(2);

  // Nothing changed: Run all keeps the takes it has.
  await runAll(page).click();
  const takes = pane(page).locator(`.react-flow__node[data-id="${aliases.takes}"]`);
  // Its state and Run show on hover, as on the Generate card.
  await takes.hover();
  await expect(takes.getByText("Up to date")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(countJobs(home, id)).toBe(2);

  // ⌥ on its own Run: new takes.
  await takes.getByRole("button", { name: /^Run / }).click({ modifiers: ["Alt"] });
  await expect.poll(() => countJobs(home, id), { timeout: 30_000 }).toBe(4);
});

test("the generating swarm fills a card of any shape, and Variations' images too", async ({
  page,
  request,
}) => {
  const webgl = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl"));
  test.skip(!webgl, "Without WebGL the cards keep their glyph");
  const token = await sessionToken(request);
  const { id } = await api<CanvasDetail>(request, token, "POST", "/api/canvases", { name: "Swarm shapes" });
  const model = "google:gemini-3.1-flash-image";
  // 16:9 is 80 by 45 cells and 3:4 is 80 by 107: an odd count of cells either way once lost the
  // whole swarm to the gaps between cells.
  const card = (as: string, ratio: string, x: number) => ({
    op: "add_node",
    as,
    type: "image.generate",
    position: { x, y: 0 },
    params: { model, prompt: `#fake:slow ${as} a lighthouse`, size: { kind: "aspect", ratio } },
  });
  const { aliases } = await api<{ aliases: Record<string, string> }>(
    request,
    token,
    "POST",
    `/api/canvases/${id}/edits`,
    {
      edits: [
        card("wide", "16:9", 0),
        card("tall", "3:4", 400),
        {
          op: "add_node",
          as: "words",
          type: "prompt",
          position: { x: 800, y: 0 },
          params: { text: "#fake:slow a lighthouse" },
        },
        {
          op: "add_node",
          as: "takes",
          type: "image.variations",
          position: { x: 1200, y: 0 },
          params: { model },
        },
        { op: "connect", source: "words", target: "takes" },
      ],
    },
  );
  await page.goto(`/canvas/${id}`);
  await runAll(page).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Run/ }).click();

  // Share of the swarm's pixels that are lit: every cell draws something, the gaps between don't.
  const lit = (node: Locator) =>
    node.locator("canvas.of-card-voxels").evaluate((el: HTMLCanvasElement) => {
      const { data } = el.getContext("2d")!.getImageData(0, 0, el.width, el.height);
      let on = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) on++;
      return on / (data.length / 4);
    });
  for (const as of ["wide", "tall", "takes"]) {
    const node = pane(page).locator(`.react-flow__node[data-id="${aliases[as]}"]`);
    await expect(node.locator("canvas.of-card-voxels")).toHaveCount(1, { timeout: 15_000 });
    await expect.poll(() => lit(node), { timeout: 10_000 }).toBeGreaterThan(0.4);
  }
  await page.getByRole("button", { name: "Stop", exact: true }).click();
});

/** A canvas built through the edits route, and its nodes' ids by alias. */
async function canvasOf(request: APIRequestContext, name: string, edits: Record<string, unknown>[]) {
  const token = await sessionToken(request);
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

const FLASH = "google:gemini-3.1-flash-image";

test("a Variations card is its images, with Run on hover and everything else in its side sheet", async ({
  page,
  request,
}) => {
  const { id, aliases } = await canvasOf(request, "Variations card", [
    { op: "add_node", as: "p", type: "prompt", position: { x: 0, y: 0 }, params: { text: "A lighthouse" } },
    {
      op: "add_node",
      as: "v",
      type: "image.variations",
      position: { x: 400, y: 0 },
      params: { model: FLASH, count: 2 },
    },
    { op: "connect", source: "p", target: "v" },
  ]);
  await page.goto(`/canvas/${id}`);
  await runEverything(page, null);
  const card = pane(page).locator(`.react-flow__node[data-id="${aliases.v}"]`);
  await expectImages(card, 2);
  // At rest: only the images. Nothing of the old footer, and the bars wait for hover.
  await expect(card.locator("textarea")).toHaveCount(0);
  await expect(card.getByText("New takes", { exact: true })).toHaveCount(0);
  await expect(card.locator(".of-card-bottom")).toHaveCSS("opacity", "0");
  await card.hover();
  await expect(card.locator(".of-card-bottom")).toHaveCSS("opacity", "1");
  await expect(card.getByText("2 new takes · Nano Banana 2")).toBeVisible();
  await expect(card.getByRole("button", { name: /^Run / })).toBeVisible();

  // The side sheet: New takes, then Prompts row by row.
  await card.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Variations" });
  await expect(sheet.getByRole("group", { name: "Takes" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: /^Run 2 takes/ })).toBeVisible();
  await sheet.getByRole("radio", { name: "Prompts" }).click();
  const first = sheet.getByRole("textbox", { name: "Prompt 1" });
  await first.fill("Golden hour");
  await first.press("Enter");
  const second = sheet.getByRole("textbox", { name: "Prompt 2" });
  await expect(second).toBeFocused();
  await second.fill("Night, a storm rolling in");
  await second.press("Enter");
  await expect(sheet.getByRole("textbox", { name: "Prompt 3" })).toBeFocused();
  await expect(sheet.getByText("2 of 8")).toBeVisible();
  await expect(sheet.getByRole("button", { name: /^Run 2 prompts/ })).toBeVisible();
  // Backspace in the empty row takes the focus back; the × removes a prompt.
  await page.keyboard.press("Backspace");
  await expect(second).toBeFocused();
  await sheet.getByRole("button", { name: "Remove prompt 1" }).click();
  await expect(sheet.getByRole("textbox", { name: "Prompt 1" })).toHaveValue("Night, a storm rolling in");
  await expect(sheet.getByText("1 of 8")).toBeVisible();
  await sheet.getByRole("radio", { name: "Models" }).click();
  await expect(sheet.locator(`[data-model-row="${FLASH}"]`)).toBeVisible();
});

test("words from a Prompt node light their link and that node, on the card and in its side sheet", async ({
  page,
  request,
}) => {
  const { id, aliases } = await canvasOf(request, "Linked text", [
    {
      op: "add_node",
      as: "p",
      type: "prompt",
      position: { x: 0, y: 0 },
      params: { text: "Soft sea mist over a quiet harbour at dawn, long exposure, muted teal and amber" },
    },
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 400, y: 0 },
      params: { model: FLASH, prompt: "in watercolour" },
    },
    { op: "connect", source: "p", target: "g" },
  ]);
  await page.goto(`/canvas/${id}`);
  // The outline goes round the whole part as one block, not round each line it wraps to.
  const oneBlock = (part: Locator) => part.evaluate((el) => el.getClientRects().length);
  const card = pane(page).locator(`.react-flow__node[data-id="${aliases.g}"]`);
  const source = pane(page).locator(`.react-flow__node[data-id="${aliases.p}"]`);
  const link = pane(page).locator("path.of-edge").first();
  await card.hover();
  const part = card.locator(".of-linked", { hasText: "Soft sea mist" });
  await expect(part).toBeVisible();
  await expect(card.locator(".of-card-prompt")).toContainText("in watercolour");
  await expect(link).not.toHaveAttribute("data-linked", /.*/);
  await part.hover();
  await expect(link).toHaveAttribute("data-linked", "true");
  await expect(source.locator("[data-linked-source]")).toHaveCount(1);
  expect(await oneBlock(part)).toBe(1);
  await page.mouse.move(5, 5);
  await expect(link).not.toHaveAttribute("data-linked", /.*/);
  await expect(source.locator("[data-linked-source]")).toHaveCount(0);

  // The side sheet shows the same words, lit the same way.
  await card.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Generate" });
  const inSheet = sheet.locator(".of-linked", { hasText: "Soft sea mist" });
  await inSheet.hover();
  await expect(link).toHaveAttribute("data-linked", "true");
  await expect(source.locator("[data-linked-source]")).toHaveCount(1);
  expect(await oneBlock(inSheet)).toBe(1);
  await page.mouse.move(5, 5);
  await expect(link).not.toHaveAttribute("data-linked", /.*/);
});

test("a Generate fed by a four-take Variations shows all four in its side sheet", async ({
  page,
  request,
}) => {
  const { id, aliases } = await canvasOf(request, "Four references", [
    { op: "add_node", as: "p", type: "prompt", position: { x: 0, y: 0 }, params: { text: "A lighthouse" } },
    {
      op: "add_node",
      as: "v",
      type: "image.variations",
      position: { x: 400, y: 0 },
      params: { model: FLASH, count: 4 },
    },
    { op: "connect", source: "p", target: "v" },
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 800, y: 0 },
      params: { model: FLASH, prompt: "in watercolour" },
    },
    { op: "connect", source: "v", target: "g" },
  ]);
  await page.goto(`/canvas/${id}`);
  const card = pane(page).locator(`.react-flow__node[data-id="${aliases.g}"]`);
  await card.dblclick({ position: { x: 160, y: 40 } });
  const sheet = page.getByRole("complementary", { name: "Generate" });
  // Before the takes exist: four empty tiles for the one link.
  await expect(sheet.locator("[data-reference-thumb]")).toHaveCount(4);
  await page.keyboard.press("Escape");
  await runEverything(page, /^Run 2 nodes · 5 images$/);
  await card.dblclick({ position: { x: 160, y: 40 } });
  await expect(sheet.locator("[data-reference-link]")).toHaveCount(1);
  await expect(sheet.locator("[data-reference-thumb] img")).toHaveCount(4);

  // Hovering the link's images in the sheet lights that link and the Variations node.
  const group = sheet.locator("[data-reference-link]");
  const edgeId = await group.getAttribute("data-reference-link");
  await group.hover();
  await expect(pane(page).locator(`.react-flow__edge[data-id="${edgeId}"] path.of-edge`)).toHaveAttribute(
    "data-linked",
    "true",
  );
  await expect(
    pane(page).locator(`.react-flow__node[data-id="${aliases.v}"] [data-linked-source]`),
  ).toHaveCount(1);
});

test("the spend pill shows what this canvas has made, and today beside it", async ({ page, request }) => {
  const { id } = await canvasOf(request, "Spend pill", [
    { op: "add_node", as: "p", type: "prompt", position: { x: 0, y: 0 }, params: { text: "A lighthouse" } },
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 400, y: 0 },
      params: { model: FLASH, batch: 2 },
    },
    { op: "connect", source: "p", target: "g" },
  ]);
  await page.goto(`/canvas/${id}`);
  const pill = page.locator("[data-canvas-spend]");
  await expect(pill).toHaveText(/This canvas\s*\$0\.00/);
  await runEverything(page, null);
  await pill.hover();
  const details = page.getByRole("tooltip");
  // Fake runs cost nothing, but their images count.
  await expect(details.getByText("2 images").first()).toBeVisible();
  await expect(details.getByText("Today, everywhere")).toBeVisible();
  // Moved there by hand, across the gap under the pill, the details stay open to click.
  const see = details.getByRole("link", { name: "See spending" });
  const to = await centreOf(see);
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await expect(see).toBeVisible();
  await page.mouse.click(to.x, to.y);
  await expect(page).toHaveURL(/\/settings\/spending$/);
});

test("Version history on an index card opens the canvas with its history", async ({ page, request }) => {
  const token = await sessionToken(request);
  const name = `History ${Date.now()}`;
  await api(request, token, "POST", "/api/canvases", { name });
  await page.goto("/canvas");
  await page.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Version history" }).click();
  await expect(page).toHaveURL(/\/canvas\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(page.getByRole("complementary", { name: "Version history" })).toBeVisible();
});

const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });

test("a locked node keeps its images: no Run, a read-only side sheet, and it stays when deleted", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const home = await libraryRoot(request, token);
  const { id, aliases } = await canvasOf(request, "Locked key visual", [
    { op: "add_node", as: "p", type: "prompt", position: { x: 0, y: 0 }, params: { text: "A lighthouse" } },
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 400, y: 0 },
      title: "Key visual",
      params: { model: FLASH },
    },
    { op: "connect", source: "p", target: "g" },
    {
      op: "add_node",
      as: "v",
      type: "image.variations",
      position: { x: 900, y: 0 },
      params: { model: FLASH, count: 2 },
    },
    { op: "connect", source: "g", target: "v" },
  ]);
  await page.goto(`/canvas/${id}`);
  await runEverything(page, /^Run 2 nodes/);
  const jobs = countJobs(home, id);
  const card = pane(page).locator(`.react-flow__node[data-id="${aliases.g}"]`);
  await expectImages(card, 1);

  // ⇧⌘L on the selected card: a lock before its name, Locked on hover, and nothing to run.
  await card.click({ position: { x: 40, y: 80 } });
  await page.keyboard.press("ControlOrMeta+Shift+L");
  await expect(card.locator("[data-label-lock]")).toBeVisible();
  await card.hover();
  await expect(card.getByText("Locked", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: /^Run / })).toHaveCount(0);

  // New words above it change nothing: it keeps its image, and what reads it stays up to date.
  await page.getByRole("textbox", { name: "Prompt text" }).fill("A lighthouse in a storm");
  await expect(page.getByText("Inputs changed")).toHaveCount(0);
  await runAll(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.waitForTimeout(1_000);
  expect(countJobs(home, id)).toBe(jobs);

  // Its side sheet says so, and nothing in it can change or run.
  await card.dblclick({ position: { x: 40, y: 80 } });
  const sheet = page.getByRole("complementary", { name: "Key visual" });
  await expect(sheet.getByText("Locked. Its images stay as they are, and it won't run again.")).toBeVisible();
  await expect(sheet.getByRole("textbox", { name: "Prompt" })).toHaveAttribute("readonly", "");
  await expect(sheet.getByRole("button", { name: /^Run/ })).toBeDisabled();
  await sheet.getByRole("button", { name: "Unlock" }).click();
  await expect(sheet.getByText(/^Locked\./)).toHaveCount(0);
  await expect(card.locator("[data-label-lock]")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Lock from the menu; locked, the menu offers Unlock and holds Run and Delete back.
  await card.click({ button: "right", position: { x: 40, y: 80 } });
  await page.getByRole("menuitem", { name: /^Lock/ }).click();
  await expect(card.locator("[data-label-lock]")).toBeVisible();
  await card.click({ button: "right", position: { x: 40, y: 80 } });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: /^Unlock/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Run/ }).first()).toHaveAttribute("data-disabled", "");
  await expect(menu.getByRole("menuitem", { name: "Delete" })).toHaveAttribute("data-disabled", "");
  await page.keyboard.press("Escape");

  // Delete leaves it where it is and says why; Unlock in the toast frees it.
  await card.click({ position: { x: 40, y: 80 } });
  await page.keyboard.press("Backspace");
  const stayed = toastWith(page, "Key visual is locked, so it stayed. Unlock it to delete it.");
  await expect(stayed).toBeVisible();
  await expect(card).toBeVisible();
  await stayed.getByRole("button", { name: "Unlock" }).click();
  await expect(card.locator("[data-label-lock]")).toHaveCount(0);
});

test("a locked frame keeps its nodes inside and takes nothing new", async ({ page, request }) => {
  const token = await sessionToken(request);
  const { id, aliases } = await canvasOf(request, "Approved", [
    {
      op: "add_node",
      as: "f",
      type: "frame",
      title: "Approved looks",
      position: { x: 0, y: 0 },
    },
    {
      op: "add_node",
      as: "n",
      type: "note",
      parentId: "f",
      position: { x: 40, y: 60 },
      params: { text: "Keep" },
    },
    { op: "add_node", as: "q", type: "prompt", position: { x: 900, y: 0 }, params: { text: "Loose" } },
  ]);
  await page.goto(`/canvas/${id}`);
  const node = (alias: string) => pane(page).locator(`.react-flow__node[data-id="${aliases[alias]}"]`);
  await expect(node("n")).toBeVisible();

  await node("f").click({ position: { x: 600, y: 380 } });
  await page.keyboard.press("ControlOrMeta+Shift+L");
  const title = node("f").getByText("1 node, locked");
  await expect(title).toBeVisible();
  await expect(node("f").locator("[data-frame-lock]")).toBeVisible();

  // Dragged towards the outside, the note stays within the frame.
  const frameBox = (await node("f").boundingBox())!;
  await dragBetween(page, await centreOf(node("n")), { x: frameBox.x + frameBox.width + 300, y: 200 });
  const noteBox = (await node("n").boundingBox())!;
  expect(noteBox.x + noteBox.width).toBeLessThanOrEqual(frameBox.x + frameBox.width + 1);

  // The Prompt dropped onto it stays out, and the toast says why.
  // Held by its 8 px top edge, clear of the arrow handles: its words are a text field.
  const prompt = node("q");
  const promptBox = (await prompt.boundingBox())!;
  await dragBetween(
    page,
    { x: promptBox.x + 30, y: promptBox.y + 4 },
    { x: frameBox.x + frameBox.width / 2, y: frameBox.y + frameBox.height / 2 },
  );
  await expect(toastWith(page, "Approved looks is locked, so nothing new can go in it.")).toBeVisible();
  await page.waitForTimeout(SETTLE_MS);
  const saved = await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`);
  expect(saved.graph.nodes.find((n) => n.id === aliases.q)?.parentId).toBeNull();
  expect(saved.graph.nodes.find((n) => n.id === aliases.f)?.locked).toBe(true);

  // Lock the Prompt too, then delete everything: both stay, and the toast counts them.
  await prompt.click({ position: { x: 30, y: 4 } });
  await page.keyboard.press("ControlOrMeta+Shift+L");
  await expect(prompt.locator("[data-label-lock]")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(toastWith(page, "2 locked nodes stayed. Unlock them to delete them.")).toBeVisible();
  await expect(pane(page).locator(".react-flow__node")).toHaveCount(3);
});

// The Assets node's picker (design q31cb): Favorites first, picked in order, reachable by keyboard.

const assetsNode = (page: Page) => pane(page).locator(".react-flow__node-image\\.asset");
const picker = (page: Page) => page.getByRole("dialog", { name: "Choose images" });

test("picking in order, removing from the Picked list, and reopening starts from what's there", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const [a, b] = [
    await makeImage(request, token, "a lantern at dusk"),
    await makeImage(request, token, "a paper boat"),
  ];
  for (const id of [a, b]) await api(request, token, "PUT", `/api/assets/${id}/favourite`);

  await openWith(page, request, [{ id: "n", type: "image.asset", x: 200, y: 200 }]);
  await assetsNode(page).getByRole("button", { name: "Choose images" }).click();
  await expect(picker(page)).toBeVisible();

  // Favorites is open by default, with both just-favourited images in it.
  await expect(picker(page).getByRole("button", { name: "Favorites" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const thumb = (prompt: string) => picker(page).getByRole("button", { name: prompt });
  await expect(thumb("a lantern at dusk")).toBeVisible();
  await expect(thumb("a paper boat")).toBeVisible();

  // Pick the newer one (paper boat) first, then the lantern: the Picked list keeps that order.
  await thumb("a paper boat").click();
  await thumb("a lantern at dusk").click();
  await expect(picker(page).getByText("Picked · 2")).toBeVisible();
  const pickedRows = picker(page).getByRole("list", { name: "Picked images" }).getByRole("listitem");
  await expect(pickedRows).toHaveCount(2);
  await expect(pickedRows.nth(0)).toContainText("a paper boat");
  await expect(pickedRows.nth(1)).toContainText("a lantern at dusk");

  // Alt+ArrowDown on the first row's grip moves it after the second, without a mouse.
  await pickedRows
    .nth(0)
    .getByRole("button", { name: /^Reorder/ })
    .focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(pickedRows.nth(0)).toContainText("a lantern at dusk");
  await expect(pickedRows.nth(1)).toContainText("a paper boat");

  // Removing the lantern leaves just the boat, order badge back to 1.
  await pickedRows
    .nth(0)
    .getByRole("button", { name: /^Remove/ })
    .click();
  await expect(picker(page).getByText("Picked · 1")).toBeVisible();
  await expect(thumb("a paper boat")).toHaveAttribute("aria-pressed", "true");

  await picker(page).getByRole("button", { name: "Add 1 image" }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(assetsNode(page).getByText("1 image")).toBeVisible();

  // Reopening (now "Change") starts from what the node has, not empty.
  await assetsNode(page).getByRole("button", { name: "Change" }).click();
  await expect(picker(page).getByText("Picked · 1")).toBeVisible();
  await expect(thumb("a paper boat")).toHaveAttribute("aria-pressed", "true");
});

test("the picker's All images count leaves videos out", async ({ page, request }) => {
  const token = await sessionToken(request);
  await makeVideo(request, token, "steam rising from a kettle for the picker count test");

  // A fresh canvas and page load each time, so the summary is read fresh rather than cached.
  await openWith(page, request, [{ id: "n", type: "image.asset", x: 200, y: 200 }]);
  await assetsNode(page).getByRole("button", { name: "Choose images" }).click();
  const allCount = () =>
    picker(page).getByRole("button", { name: "All images" }).locator("span").last().textContent();
  const before = Number(await allCount());

  await makeImage(request, token, "a kettle boiling over for the picker count test");
  await openWith(page, request, [{ id: "n", type: "image.asset", x: 200, y: 200 }]);
  await assetsNode(page).getByRole("button", { name: "Choose images" }).click();
  await expect.poll(async () => Number(await allCount())).toBe(before + 1);
});

test("a folder in Places browses that folder, and Cancel changes nothing on the node", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const id = await makeImage(request, token, "a rowboat on the lake");
  const folder = await api<{ id: string }>(request, token, "POST", "/api/folders", { name: "Boats" });
  await api(request, token, "PUT", `/api/assets/${id}/folders/${folder.id}`);

  await openWith(page, request, [{ id: "n", type: "image.asset", x: 200, y: 200 }]);
  await assetsNode(page).getByRole("button", { name: "Choose images" }).click();
  await expect(picker(page)).toBeVisible();

  await picker(page).getByRole("button", { name: "Boats" }).click();
  await expect(picker(page).getByRole("button", { name: "Boats" })).toHaveAttribute("aria-pressed", "true");
  const thumb = picker(page).getByRole("button", { name: "a rowboat on the lake" });
  await expect(thumb).toBeVisible();
  await thumb.click();
  await expect(picker(page).getByText("Picked · 1")).toBeVisible();

  await picker(page).getByRole("button", { name: "Cancel" }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(assetsNode(page).getByText("Pick from your library")).toBeVisible();
});

// The Edit node (designs nRuORN2ZyA, MZI3JqbHJr, Q9q9tToKj4): made from an image node's menu, its
// mask painted in its own window.

test("Edit on an image node adds a wired Edit node, and its mask is painted in a window", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const photo = await makeImage(request, token, "white vases with red berries", "3:4");
  const { id, aliases } = await canvasOf(request, "Still life", [
    {
      op: "add_node",
      as: "u",
      type: "image.upload",
      position: { x: 0, y: 0 },
      params: { assetIds: [photo] },
    },
  ]);
  await page.goto(`/canvas/${id}`);
  const upload = pane(page).locator(`.react-flow__node[data-id="${aliases.u}"]`);
  await expect(upload).toBeVisible();

  // Right-click, Edit: a new Edit node beside it, wired, selected, its settings open.
  await upload.click({ button: "right", position: { x: 140, y: 120 } });
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const edit = pane(page).locator(".react-flow__node-image\\.edit");
  await expect(edit).toHaveCount(1);
  await expect(edit).toHaveClass(/selected/);
  const settings = page.getByRole("complementary", { name: "Edit" });
  await expect(settings.getByText("Not painted yet. Paint it to run.")).toBeVisible();
  // It waits for a mask: Paint mask covers the card, and Run waits. Selected, no bar shows over the
  // cover (YyIfrxsFFt): no pill, no node menu.
  await expect(edit.getByText("Paint where the image should change.")).toBeVisible();
  await expect(settings.getByRole("button", { name: /^Run/ })).toBeDisabled();
  await expect(edit.getByRole("button", { name: "Node menu" })).toBeHidden();
  // Its references input draws the Images icon (BDnK6).
  await expect(
    edit.locator('.react-flow__handle[data-handleid="input_images"] svg.lucide-images'),
  ).toHaveCount(1);

  // Opened and closed from the keyboard, the window hands focus back to Paint.
  const paintButton = settings.getByRole("button", { name: "Paint", exact: true });
  await paintButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Paint the mask" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Paint the mask" })).toBeHidden();
  await expect(paintButton).toBeFocused();

  // Paint a stroke, then Save mask.
  await edit.getByRole("button", { name: "Paint mask" }).click();
  const window = page.getByRole("dialog", { name: "Paint the mask" });
  await expect(window).toBeVisible();
  const surface = window.locator("[data-paint-input]");
  const box = (await surface.boundingBox())!;
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 3 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + i * 4, from.y + i * 6);
  await page.mouse.up();
  await window.getByRole("button", { name: "Save mask" }).click();
  await expect(window).toBeHidden();
  await expect(settings.getByText("Painted on the input image")).toBeVisible();
  await expect(edit.getByText("Paint where the image should change.")).toBeHidden();
  // The Paint mask it was opened from went with the cover, so focus goes to the node itself.
  await expect(edit).toBeFocused();

  // Saved as a mask for that very image, and the node reads it through its image input.
  await page.waitForTimeout(SETTLE_MS);
  const { graph } = await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`);
  const saved = graph.nodes.find((n) => n.type === "image.edit")!;
  expect(saved.params.maskFor).toBe(photo);
  expect(typeof saved.params.maskAssetId).toBe("string");
  expect(graph.edges).toEqual([
    expect.objectContaining({
      source: aliases.u,
      sourceHandle: "images",
      target: saved.id,
      targetHandle: "image",
    }),
  ]);
  const home = await libraryRoot(request, token);
  const [mask] = queryDb<{ kind: string; parent: string }>(
    home,
    "select kind, parent_asset_id as parent from assets where id = ?",
    saved.params.maskAssetId as string,
  );
  expect(mask).toEqual({ kind: "mask", parent: photo });

  // One undo takes the mask back off.
  await pane(page).click({ position: { x: 900, y: 700 } });
  await page.keyboard.press("ControlOrMeta+z");
  await expect(edit.getByText("Paint where the image should change.")).toBeVisible();
});

test("an Edit node runs its painted mask on OpenAI, shows what it made, and Keep the rest turns off for free", async ({
  page,
  request,
}) => {
  const token = await sessionToken(request);
  const home = await libraryRoot(request, token);
  // OpenAI's fake key too, with its mask model as the default: Nano Banana 3 takes a mask and is
  // the default edit model otherwise, and this run is about OpenAI's mask and Keep the rest.
  const { defaultModel } = await api<{ defaultModel: string | null }>(request, token, "GET", "/api/settings");
  await api(request, token, "PUT", "/api/settings/keys/openai", { apiKey: FAKE_KEY });
  await api(request, token, "PATCH", "/api/settings", { defaultModel: "openai:gpt-image-2.5-sunburst" });
  try {
    const photo = await makeImage(request, token, "a blue door in a white wall", "3:4");
    const { id, aliases } = await canvasOf(request, "Front door", [
      {
        op: "add_node",
        as: "u",
        type: "image.upload",
        position: { x: 0, y: 0 },
        params: { assetIds: [photo] },
      },
    ]);
    const requested: string[] = [];
    page.on("request", (r) => requested.push(r.url()));
    await page.goto(`/canvas/${id}`);
    const upload = pane(page).locator(`.react-flow__node[data-id="${aliases.u}"]`);
    await expect(upload).toBeVisible();

    // Right-click, Edit: a new Edit node wired to the photo.
    await upload.click({ button: "right", position: { x: 140, y: 120 } });
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    const edit = pane(page).locator(".react-flow__node-image\\.edit");
    await expect(edit).toHaveCount(1);
    const settings = page.getByRole("complementary", { name: "Edit" });

    // Paint the mask and save it.
    await edit.getByRole("button", { name: "Paint mask" }).click();
    const window = page.getByRole("dialog", { name: "Paint the mask" });
    const surface = window.locator("[data-paint-input]");
    const box = (await surface.boundingBox())!;
    const from = { x: box.x + box.width / 3, y: box.y + box.height / 3 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + i * 6, from.y + i * 6);
    await page.mouse.up();
    await window.getByRole("button", { name: "Save mask" }).click();
    await expect(window).toBeHidden();

    // Words, then Run: the photo shows until the edit takes its place.
    await settings.getByRole("textbox", { name: "What to change" }).fill("a red door");
    const run = settings.getByRole("button", { name: /^Run/ });
    await expect(run).toBeEnabled();
    const image = edit.locator("img.of-card-image");
    const before = await image.getAttribute("src");
    await run.click();
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible({ timeout: 20_000 });

    // Inpainted at OpenAI with the painted mask, the rest put back, and shown on the card.
    const sets = () =>
      queryDb<{ provider_id: string; op: string; request_json: string; asset: string; op_params: string }>(
        home,
        `select job_sets.provider_id, job_sets.op, job_sets.request_json, assets.id as asset, assets.op_params
         from job_sets left join assets on assets.job_set_id = job_sets.id
         where job_sets.canvas_id = ? order by job_sets.created_at`,
        id,
      );
    const { graph } = await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`);
    const node = graph.nodes.find((n) => n.type === "image.edit")!;
    const [first] = sets();
    expect(first).toMatchObject({ provider_id: "openai", op: "inpaint" });
    expect(JSON.parse(first!.request_json)).toMatchObject({
      base: { assetId: photo },
      mask: { assetId: node.params.maskAssetId, composite: true, expandPx: 4, featherPx: 8 },
    });
    expect(JSON.parse(first!.op_params)).toMatchObject({ edit: { composite: { applied: true } } });
    expect(node.result?.assetIds).toEqual([first!.asset]);
    await expect.poll(() => requested.some((url) => url.includes(`/files/thumb/${first!.asset}`))).toBe(true);
    await expect.poll(() => image.getAttribute("src")).not.toBe(before);
    await expectImages(edit, 1);

    // The inspector still shows the mask it painted.
    await expect(settings.getByText("Painted on the input image")).toBeVisible();

    // Keep the rest, off after a run: free. The node stays done and shows the model's own result,
    // saved as an image of its own; on again goes back to the same kept edit. No new run either way.
    const keep = settings.getByRole("switch", { name: "Keep the rest of the image" });
    await expect(keep).toBeChecked();
    await expect(
      settings.getByText("Keeps the original wherever the model didn't really change it."),
    ).toBeVisible();
    await expect(
      settings.getByText("Changes here update the result for free. No new generation."),
    ).toBeVisible();
    const shown = async () => {
      const saved = await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`);
      return saved.graph.nodes.find((n) => n.type === "image.edit")!.result!;
    };
    await keep.click();
    await expect(keep).not.toBeChecked();
    await expect(settings.getByText("Showing the model's own result.")).toBeVisible();
    await expect.poll(async () => (await shown()).outputs[0]?.keptEdit).toBe(first!.asset);
    const own = (await shown()).assetIds[0]!;
    expect(own).not.toBe(first!.asset);
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    await keep.click();
    await expect(keep).toBeChecked();
    await expect.poll(async () => (await shown()).assetIds).toEqual([first!.asset]);
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    expect(sets()).toHaveLength(1);

    // Off again, then new words: out of date, and its next run keeps the model's whole result.
    await keep.click();
    await expect.poll(async () => (await shown()).outputs[0]?.keptEdit).toBe(first!.asset);
    await settings.getByRole("textbox", { name: "What to change" }).fill("a yellow door");
    await expect(edit.locator('.of-card[data-phase="changed"]')).toBeVisible();
    await settings.getByRole("button", { name: /^Run/ }).click();
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible({ timeout: 20_000 });
    const [, second] = sets();
    expect(JSON.parse(second!.request_json).mask).toMatchObject({ composite: false });
    expect(JSON.parse(second!.op_params)).toMatchObject({ edit: { composite: { applied: false } } });
  } finally {
    await api(request, token, "PATCH", "/api/settings", { defaultModel });
    await request.delete("/api/settings/keys/openai", { headers: { [SESSION_HEADER]: token } });
  }
});

const OPENAI_EDIT = "openai:gpt-image-2";

/**
 * A photo, an Edit node on it with a painted mask, and a node that reads what the edit made, all
 * run once: the Edit node's settings open. Leaves OpenAI's fake key in place; the caller removes it.
 */
async function ranEditCanvas(page: Page, request: APIRequestContext, name: string) {
  const token = await sessionToken(request);
  await api(request, token, "PUT", "/api/settings/keys/openai", { apiKey: FAKE_KEY });
  const photo = await makeImage(request, token, `a green door in a brick wall ${Date.now()}`, "3:4");
  const { id, aliases } = await canvasOf(request, name, [
    {
      op: "add_node",
      as: "u",
      type: "image.upload",
      position: { x: 0, y: 0 },
      params: { assetIds: [photo] },
    },
    {
      op: "add_node",
      as: "e",
      type: "image.edit",
      position: { x: 420, y: 0 },
      params: { model: OPENAI_EDIT, prompt: "a red door" },
    },
    {
      op: "add_node",
      as: "g",
      type: "image.generate",
      position: { x: 840, y: 0 },
      params: { model: FLASH, prompt: "a poster of this door" },
    },
    { op: "connect", source: "u", sourceHandle: "images", target: "e", targetHandle: "image" },
    { op: "connect", source: "e", sourceHandle: "images", target: "g", targetHandle: "input_images" },
  ]);
  await page.goto(`/canvas/${id}`);
  const edit = pane(page).locator(`.react-flow__node[data-id="${aliases.e}"]`);
  const after = pane(page).locator(`.react-flow__node[data-id="${aliases.g}"]`);
  await expect(edit).toBeVisible();
  await edit.getByRole("button", { name: "Paint mask" }).click();
  const window = page.getByRole("dialog", { name: "Paint the mask" });
  const box = (await window.locator("[data-paint-input]").boundingBox())!;
  const from = { x: box.x + box.width / 3, y: box.y + box.height / 3 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + i * 6, from.y + i * 6);
  await page.mouse.up();
  await window.getByRole("button", { name: "Save mask" }).click();
  await expect(window).toBeHidden();
  await runEverything(page, /^Run 2 nodes/);
  await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible({ timeout: 20_000 });
  await expect(after.locator('.of-card[data-phase="done"]')).toBeVisible({ timeout: 20_000 });
  await edit.dblclick({ position: { x: 160, y: 40 } });
  const settings = page.getByRole("complementary", { name: "Edit" });
  await expect(settings.locator('[data-keep-rest-block="after"]')).toBeVisible();
  return { id, aliases, token, edit, after, settings };
}

/** The edit's picture on its card. */
const cardImage = (node: Locator) => node.locator("img.of-card-image");

test("after an Edit node ran, Feather and Expand blend it again for free: it stays done, what reads it goes out of date", async ({
  page,
  request,
}) => {
  const home = await libraryRoot(request, await sessionToken(request));
  const { id, aliases, token, edit, after, settings } = await ranEditCanvas(page, request, "Free blend");
  try {
    const jobs = countJobs(home, id);
    const result = async () =>
      (await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`)).graph.nodes.find(
        (n) => n.id === aliases.e,
      )!.result!;
    const [made] = (await result()).assetIds;
    const shaOf = () =>
      queryDb<{ sha256: string }>(home, "select sha256 from assets where id = ?", made!)[0]!.sha256;
    const sha = shaOf();
    // The card draws from a blob, so what it asked the server for tells which file it shows.
    const asked: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes(`/files/thumb/${made}`)) asked.push(r.url());
    });
    const versionOf = (url: string) => new URL(url).searchParams.get("v");

    // Feather all the way, by keyboard: one change, blended on release.
    const feather = settings.locator('[data-keep-rest="featherPx"]').getByRole("slider");
    await feather.focus();
    await page.keyboard.press("End");
    await expect(settings.locator('[data-keep-rest="featherPx"]')).toContainText("32 px");
    await expect.poll(shaOf, { timeout: 15_000 }).not.toBe(sha);
    // Expand a step more, the same way.
    const expand = settings.locator('[data-keep-rest="expandPx"]').getByRole("slider");
    await expand.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await result()).assetIds).toEqual([made]);

    // Still done, the same image in place, and what reads it is out of date. No model ran.
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    await expect(after.getByText("Inputs changed")).toBeVisible();
    await expect.poll(() => asked.some((url) => versionOf(url) !== null)).toBe(true);
    expect(countJobs(home, id)).toBe(jobs);

    // After a reload the card asks for the new file, not the one cached before the blend.
    asked.length = 0;
    await page.reload();
    await expect(cardImage(edit)).toBeVisible();
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    // The version is the start of the file's hash, so it names the file blended last.
    const blended = shaOf().slice(0, 12);
    expect(blended).not.toBe(sha.slice(0, 12));
    expect(asked.map(versionOf)).toEqual(asked.map(() => blended));
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    await expect(after.getByText("Inputs changed")).toBeVisible();
  } finally {
    await request.delete("/api/settings/keys/openai", { headers: { [SESSION_HEADER]: token } });
  }
});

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
      direction: s.flexDirection,
      align: s.alignItems,
      justify: s.justifyContent,
      display: s.display,
      opacity: s.opacity,
      font: `${s.fontSize} ${s.fontWeight}`,
      family: s.fontFamily,
      color: s.color,
      background: s.backgroundColor,
      ring: s.boxShadow,
    };
  });

/**
 * What the server says the edit can do, changed: the fake models always fall back to the mask, so
 * the smart states only show this way.
 */
async function keepRestSays(page: Page, change: Record<string, unknown>) {
  await page.unroute("**/api/assets/*/keep-rest");
  await page.route("**/api/assets/*/keep-rest", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), ...change } });
  });
}

test("an Edit node that ran shows how it keeps the rest: smart, mask only, or made before results were kept", async ({
  page,
  request,
}) => {
  // The design is drawn in the dark theme.
  await page.emulateMedia({ colorScheme: "dark" });
  const { token, edit, settings } = await ranEditCanvas(page, request, "Keep the rest states");
  try {
    const block = settings.locator("[data-keep-rest-block]");
    const keep = settings.getByRole("switch", { name: "Keep the rest of the image" });
    const sensitivity = settings.locator('[data-keep-rest="sensitivity"]');
    const note = (words: string | RegExp) => block.getByText(words);
    const reopen = async () => {
      await page.reload();
      await edit.dblclick({ position: { x: 160, y: 40 } });
      await expect(block).toBeVisible();
    };
    const FREE = "Changes here update the result for free. No new generation.";

    // Smart: no note, every slider live, Fix spots by hand and the hint after them.
    await keepRestSays(page, { available: true, keep: true, mode: "smart", fellBack: null });
    await reopen();
    await expect(block).toHaveAttribute("data-keep-rest-block", "after");
    await expect(block.locator("svg.lucide-info")).toHaveCount(0);
    await expect(sensitivity).toHaveCSS("opacity", "1");
    await expect(settings.getByRole("button", { name: "Touch up" })).toBeEnabled();
    await expect(note(FREE)).toBeVisible();

    // Canvas / Inspector / Image edit / Smart, after a run (KyWrAiBwam, 3ydiGwTdUW), measured.
    expect(await drawn(block)).toMatchObject({ direction: "column", gap: "4px", display: "flex" });
    const switchRow = keep.locator("xpath=ancestor::*[contains(@class,'px-2')][1]");
    expect(await drawn(switchRow)).toMatchObject({
      direction: "row",
      gap: "16px",
      padding: "4px 2px 4px 2px",
      justify: "space-between",
      align: "center",
    });
    expect(await drawn(switchRow.getByText("Keep the rest of the image"))).toMatchObject({
      font: "13px 500",
    });
    expect(await drawn(switchRow.getByText(/^Keeps the original wherever/))).toMatchObject({
      font: "12px 400",
    });
    expect(await drawn(keep)).toMatchObject({ w: 32, h: 18 });
    expect(await drawn(sensitivity)).toMatchObject({
      direction: "column",
      gap: "8px",
      padding: "4px 2px 4px 2px",
    });
    const control = sensitivity.getByRole("slider").locator("xpath=ancestor::*[contains(@class,'h-18')][1]");
    expect(await drawn(control)).toMatchObject({ h: 18, gap: "12px", align: "center" });
    const value = control.getByText("50%");
    expect(await drawn(value)).toMatchObject({ font: "12px 400" });
    expect((await drawn(value)).family).toContain("JetBrains Mono");
    const fixRow = settings.getByText("Fix spots by hand").locator("xpath=../..");
    expect(await drawn(fixRow)).toMatchObject({
      direction: "row",
      gap: "16px",
      padding: "4px 2px 4px 2px",
      justify: "space-between",
      align: "center",
    });
    const touchUp = settings.getByRole("button", { name: "Touch up" });
    expect(await drawn(touchUp)).toMatchObject({
      h: 32,
      radius: "8px",
      gap: "6px",
      padding: "0px 12px 0px 12px",
    });
    // Control: #202327 with a #FFFFFF14 line (drawn as an inset ring), words #F5F6F7.
    expect(await drawn(touchUp)).toMatchObject({
      font: "13px 600",
      background: "rgb(32, 35, 39)",
      color: "rgb(245, 246, 247)",
    });
    expect((await drawn(touchUp)).ring).toContain("rgba(255, 255, 255, 0.08) 0px 0px 0px 1px inset");
    expect(await touchUp.locator("svg.lucide-paintbrush").boundingBox()).toMatchObject({
      width: 14,
      height: 14,
    });
    const hint = note(FREE).locator("..");
    expect(await drawn(hint)).toMatchObject({
      direction: "row",
      gap: "8px",
      padding: "0px 2px 0px 2px",
      align: "center",
    });
    expect(await drawn(note(FREE))).toMatchObject({ font: "12px 400" });
    expect(await hint.locator("svg.lucide-zap").boundingBox()).toMatchObject({ width: 14, height: 14 });
    // Note and hint words are the secondary text colour, #F5F6F79E.
    expect((await drawn(note(FREE))).color).toBe("rgba(245, 246, 247, 0.62)");

    // Mask only: the note says why, and Sensitivity has nothing to say.
    await keepRestSays(page, { available: true, keep: true, mode: "smart", fellBack: "no_match" });
    await reopen();
    await expect(note(/^Kept by your mask only/)).toBeVisible();
    await expect(sensitivity).toHaveCSS("opacity", "0.4");
    await expect(settings.locator('[data-keep-rest="featherPx"]')).toHaveCSS("opacity", "1");

    // Made before results were kept: the note, the switch resting, no touch up and nothing free.
    await keepRestSays(page, { available: false, unavailable: "not_stored", note: undefined });
    await reopen();
    await expect(note("This edit was made before the model's result was kept.")).toBeVisible();
    await expect(keep).toBeDisabled();
    await expect(settings.getByRole("button", { name: "Touch up" })).toHaveCount(0);
    await expect(note(FREE)).toHaveCount(0);
  } finally {
    await request.delete("/api/settings/keys/openai", { headers: { [SESSION_HEADER]: token } });
  }
});

test("Touch up on an Edit node that ran: brushes in a window, Apply blends it again for free, undo takes it back", async ({
  page,
  request,
}) => {
  // The design is drawn in the dark theme.
  await page.emulateMedia({ colorScheme: "dark" });
  const home = await libraryRoot(request, await sessionToken(request));
  const { id, aliases, token, edit, after, settings } = await ranEditCanvas(page, request, "Touch up");
  try {
    const jobs = countJobs(home, id);
    const node = async () =>
      (await api<CanvasDetail>(request, token, "GET", `/api/canvases/${id}`)).graph.nodes.find(
        (n) => n.id === aliases.e,
      )!;
    const [made] = (await node()).result!.assetIds;
    const fixesUrl = async () =>
      (await api<{ fixesUrl: string | null }>(request, token, "GET", `/api/assets/${made}/keep-rest`))
        .fixesUrl;
    expect(await fixesUrl()).toBeNull();

    await settings.getByRole("button", { name: "Touch up" }).click();
    const window = page.getByRole("dialog", { name: "Touch up the result" });
    await expect(window).toBeVisible();
    await expect(
      window.getByText(
        "Paint where to use the model and where to keep the original. It's free and shows right away.",
      ),
    ).toBeVisible();
    const sources = window.locator("[data-sources]");
    await expect(sources.locator("[data-from-model][data-ready]")).toHaveCount(1);
    const apply = window.getByRole("button", { name: "Apply", exact: true });
    await expect(apply).toBeDisabled();

    // Canvas / Mask window / Touch up (i2iySzYlSg), measured once it has popped in: mid-way, it's
    // drawn a little smaller.
    await window.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const surface = window.locator("[data-touch-up-window]").or(window).first();
    expect(await drawn(surface)).toMatchObject({ w: 1152, gap: "20px", padding: "24px 24px 24px 24px" });
    const toolbar = window.getByRole("toolbar", { name: "Touch up" });
    expect(await drawn(toolbar)).toMatchObject({ radius: "12px", gap: "2px", padding: "4px 4px 4px 4px" });
    const stage = toolbar.locator("..");
    expect(await drawn(stage)).toMatchObject({ h: 560, radius: "14px" });
    const stageBox = (await stage.boundingBox())!;
    const toolbarBox = (await toolbar.boundingBox())!;
    expect(Math.round(stageBox.y + stageBox.height - (toolbarBox.y + toolbarBox.height))).toBe(12);
    expect(Math.round(toolbarBox.x + toolbarBox.width / 2)).toBe(Math.round(stageBox.x + stageBox.width / 2));
    const model = toolbar.getByRole("button", { name: "Use the model here" });
    expect(await drawn(model)).toMatchObject({
      h: 36,
      radius: "8px",
      gap: "6px",
      padding: "0px 12px 0px 12px",
    });
    expect(await model.locator("svg.lucide-sparkles").boundingBox()).toMatchObject({ width: 14, height: 14 });
    await expect(
      toolbar.getByRole("button", { name: "Use the original here" }).locator("svg.lucide-image"),
    ).toHaveCount(1);
    await expect(toolbar.getByRole("button", { name: "Undo" }).locator("svg.lucide-undo-2")).toHaveCount(1);
    // In the window the toolbar has no Size or Done: those are beside it and in the footer.
    await expect(toolbar.getByRole("button", { name: "Done" })).toHaveCount(0);
    const brushCard = window.locator("[data-touch-up-brush]");
    expect(await drawn(brushCard)).toMatchObject({
      w: 300,
      radius: "14px",
      gap: "12px",
      padding: "12px 12px 12px 12px",
    });
    await expect(brushCard.getByText("Brush size")).toBeVisible();
    const legend = window.getByText("From the model").locator("../..");
    expect(await drawn(legend)).toMatchObject({
      w: 300,
      direction: "column",
      radius: "14px",
      gap: "10px",
      padding: "12px 12px 12px 12px",
      background: "rgb(14, 16, 18)",
    });
    expect(await drawn(window.getByText("From the model").locator(".."))).toMatchObject({ gap: "6px" });
    await expect(legend.getByText("Your mask")).toBeVisible();
    expect(await drawn(apply)).toMatchObject({ h: 40, radius: "10px" });

    // The original back over part of what the model made.
    await toolbar.getByRole("button", { name: "Use the original here" }).click();
    await expect(toolbar.getByRole("button", { name: "Use the original here" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const box = (await sources.boundingBox())!;
    const from = { x: box.x + box.width / 3, y: box.y + box.height / 3 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + i * 6, from.y + i * 6);
    await page.mouse.up();
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(window).toBeHidden();

    // Still done, what reads it out of date, the fix layer kept, and no model ran.
    await expect.poll(async () => (await node()).params.touchUp).toMatch(/^[0-9a-f]{12}$/);
    expect(await fixesUrl()).not.toBeNull();
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    await expect(after.getByText("Inputs changed")).toBeVisible();
    expect(countJobs(home, id)).toBe(jobs);

    // Undo on the canvas takes the touch up back: no fix layer, still done.
    await pane(page).click({ position: { x: 20, y: 400 } });
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await node()).params.touchUp ?? null).toBeNull();
    await expect.poll(fixesUrl).toBeNull();
    await expect(edit.locator('.of-card[data-phase="done"]')).toBeVisible();
    expect(countJobs(home, id)).toBe(jobs);
  } finally {
    await request.delete("/api/settings/keys/openai", { headers: { [SESSION_HEADER]: token } });
  }
});
