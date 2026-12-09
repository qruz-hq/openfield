import { expect, type Locator, type Page, type Request, test } from "@playwright/test";
import { newId } from "../packages/core/src/ids.ts";
import { api, FAKE_KEY, SESSION_HEADER, sessionToken } from "./support";

// Nano Banana 3 and 2.1 in the web app, against the fake Google: Advanced in the composer (design
// B9lPzakPdv, 9S2HYW3pUE), Paint area and its Image too large note (aMaFbeNbi1, LoTKArL864), Layers
// (9FmJiJEcrJ), Upscale (2qyvgfDQga, KVEjVLrYwK) and an image with an SVG (5tLc9NpJLx).

test.describe.configure({ mode: "serial" });
// The design is drawn in the dark theme.
test.use({ colorScheme: "dark" });

const NB3 = "google:gemini-nano-banana-3";

let prompts = 0;
const unique = (words: string) => `${words} ${Date.now().toString(36)}${prompts++}`;

const detail = (page: Page) => page.getByRole("dialog").first();

const isPost = (path: RegExp) => (request: Request) =>
  request.method() === "POST" && path.test(new URL(request.url()).pathname);

/** Waits out opening animations, so boxes are measured at their full size. */
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (a) => a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY || a.playState !== "running",
      ),
  );

/** The box a node describes, as the browser drew it. */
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
    };
  });

/** An image made by Nano Banana 3 through the API, as a run would make it; its id. */
async function nb3Image(page: Page, token: string, prompt: string, options: Record<string, unknown> = {}) {
  const accepted = await api<{ jobSet: { id: string } }>(page.request, token, "POST", "/api/generate", {
    idempotencyKey: newId(),
    model: NB3,
    op: "generate",
    prompt,
    size: { kind: "aspect", ratio: "3:4" },
    batch: 1,
    source: "api",
    ...options,
  });
  let id: string | null = null;
  await expect
    .poll(
      async () => {
        const sets = await api<{
          items: { jobSet: { id: string; status: string }; assets?: { id: string }[] }[];
        }>(page.request, token, "GET", "/api/job-sets?status=all");
        const set = sets.items.find((s) => s.jobSet.id === accepted.jobSet.id);
        id = set?.assets?.[0]?.id ?? null;
        return set?.jobSet.status;
      },
      { timeout: 20_000 },
    )
    .toBe("succeeded");
  if (!id) {
    const list = await api<{ items: { id: string; prompt: string }[] }>(
      page.request,
      token,
      "GET",
      "/api/assets?limit=20",
    );
    id = list.items.find((item) => item.prompt === prompt)?.id ?? null;
  }
  if (!id) throw new Error("no image");
  return id;
}

/** A solid JPEG of any size, drawn in the page, uploaded as the library's Upload does. */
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
    multipart: { file: { name: "vases.jpg", mimeType: "image/jpeg", buffer: Buffer.from(base64, "base64") } },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

test("Advanced: Thinking, searches, File type and Transparent background, locked for an SVG", async ({
  page,
}) => {
  const token = await sessionToken(page.request);
  await api(page.request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  await page.goto(`/image?model=${encodeURIComponent(NB3)}`);
  await page.getByRole("textbox", { name: "Describe the image you want" }).fill(unique("a gallery poster"));

  const chip = page.getByRole("button", { name: /^Advanced/ });
  await chip.click();
  const popover = page.getByRole("dialog").filter({ hasText: "Search the web" });
  await expect(popover).toBeVisible();
  await settled(page);
  expect(await drawn(popover)).toMatchObject({ w: 380, padding: "8px 8px 8px 8px", gap: "2px" });
  await expect(popover.getByRole("radio", { name: "Medium" })).toBeChecked();
  await expect(popover).toContainText("0changed");

  // Transparent background counts as a change and goes with the run as the background.
  await popover.getByRole("switch", { name: "Transparent background" }).click();
  await popover.getByRole("switch", { name: "Search images" }).click();
  await expect(chip).toHaveAccessibleName(/2 changed/);
  const transparent = page.waitForRequest(isPost(/^\/api\/generate$/));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Generate/ }).click();
  const sent = (await transparent).postDataJSON();
  expect(sent.background).toBe("transparent");
  expect(sent.providerOptions).toEqual({ imageSearch: true });
  expect(sent.output).toBeUndefined();

  // An SVG: Thinking fixed at High and dimmed, the searches and transparency off, saying why.
  await page
    .getByRole("textbox", { name: "Describe the image you want" })
    .fill(unique("a poster with words"));
  await chip.click();
  await popover.getByRole("combobox", { name: "File type" }).click();
  await page.getByRole("option", { name: "SVG with editable text" }).click();
  await expect(popover.getByRole("radio", { name: "High" })).toBeChecked();
  await expect(popover).toContainText("SVG files always think at High.");
  await expect(popover.getByRole("switch", { name: "Search images" })).toBeDisabled();
  await expect(popover.getByRole("switch", { name: "Search images" })).not.toBeChecked();
  await expect(popover.getByRole("switch", { name: "Transparent background" })).toBeDisabled();
  const svg = page.waitForRequest(isPost(/^\/api\/generate$/));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Generate/ }).click();
  const svgBody = (await svg).postDataJSON();
  expect(svgBody.providerOptions).toEqual({ fileType: "svg" });
  expect(svgBody.background).toBeUndefined();

  // Reset all puts every field back.
  await chip.click();
  await popover.getByRole("button", { name: "Reset all" }).click();
  await expect(chip).toHaveAccessibleName("Advanced");
  await expect(popover.getByRole("radio", { name: "Medium" })).toBeChecked();
});

test("Paint area: its own note, no Hardness, Keep the rest off, and a too big image held back", async ({
  page,
}) => {
  const token = await sessionToken(page.request);
  await api(page.request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const id = await nb3Image(page, token, unique("white vases"));
  await page.goto(`/image?asset=${id}&tab=edit`);
  const view = detail(page);
  const panel = view.getByRole("tabpanel", { name: "Edit" });
  await panel
    .getByRole("button", { name: /Model|Nano Banana/ })
    .first()
    .click();
  await page.getByRole("option", { name: /^Nano Banana 3/ }).click();
  await expect(panel).toContainText(
    "Changes only what you paint. The edge blends into the area around it, so pixels close to it can shift slightly.",
  );
  await expect(panel.getByRole("switch", { name: "Keep the rest of the image" })).not.toBeChecked();
  await expect(panel).toContainText("Nano Banana 3 already leaves the rest nearly untouched.");
  await expect(panel.getByText("Feather", { exact: true })).toHaveCount(0);
  const brush = page.getByRole("group", { name: "Brush options" });
  await expect(brush).toBeVisible();
  await expect(brush.getByText("Hardness")).toHaveCount(0);

  // A photo past about 4 megapixels: the note above the form, Generate held back with its price.
  await page.goto("/image");
  const big = await uploadJpeg(page, token, 2400, 3200);
  await page.goto(`/image?asset=${big}&tab=edit`);
  const blocked = detail(page).getByRole("tabpanel", { name: "Edit" });
  await expect(blocked.getByText("Too big for Nano Banana 3")).toBeVisible();
  await expect(blocked).toContainText("This one is 2400 × 3200.");
  await expect(blocked).toContainText("This image is 2400 × 3200.");
  await expect(blocked.getByRole("switch", { name: "Keep the rest of the image" })).toHaveCount(0);
  await expect(blocked.getByRole("button", { name: /^Generate/ })).toBeDisabled();
  await expect(blocked.getByRole("button", { name: /^Generate/ })).toContainText("$");
  await blocked.getByRole("button", { name: "Use Sketch & point" }).click();
  await expect(page.getByRole("radio", { name: "Sketch & point" })).toBeChecked();
  await expect(blocked).toContainText("Your marks are drawn on the copy it sees.");
  await expect(blocked.getByText("Too big for Nano Banana 3")).toHaveCount(0);
});

test("Layers: a count with the background in it, and its price from the estimate", async ({ page }) => {
  const token = await sessionToken(page.request);
  await api(page.request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const id = await nb3Image(page, token, unique("a still life to split"));
  await page.goto(`/image?asset=${id}&tab=layers`);
  const panel = detail(page).getByRole("tabpanel", { name: "Layers" });
  await panel
    .getByRole("button", { name: /Nano Banana|Seedream|Model/ })
    .first()
    .click();
  await page.getByRole("option", { name: /^Nano Banana 3/ }).click();
  await expect(panel.getByText("Layers", { exact: true })).toBeVisible();
  await expect(panel).toContainText(
    "Background included. Nano Banana 3 makes 3 to 6 and may return one more or one fewer.",
  );
  await expect(panel).toContainText("Each layer");
  await expect(panel).toContainText("Thinking and the image sent");
  await expect(panel).toContainText("4 layers");
  await expect(panel).toContainText("You pay for each layer Google returns.");

  await panel.getByRole("button", { name: /^Separate layers/ }).click();
  await expect(panel.getByText(/layers and a background$/)).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText("Background", { exact: true })).toBeVisible();
});

test("Upscale: sizes with their prices, then the new image opens on Info and says where it came from", async ({
  page,
}) => {
  const token = await sessionToken(page.request);
  await api(page.request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const prompt = unique("white vases, red berries");
  const id = await nb3Image(page, token, prompt);
  await page.goto(`/image?asset=${id}`);
  const view = detail(page);
  await view.getByRole("button", { name: "Upscale", exact: true }).click();
  const menu = page.getByRole("dialog").filter({ hasText: "Upscale to" });
  await settled(page);
  expect(await drawn(menu)).toMatchObject({ w: 300, padding: "8px 8px 8px 8px", gap: "2px" });
  const rows = menu.getByRole("option");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2)).toContainText(/8K.*in two steps/);
  await settled(page);
  expect(await drawn(rows.nth(0))).toMatchObject({ h: 48, padding: "0px 12px 0px 12px", gap: "12px" });
  await rows.nth(2).click();
  const upscale = page.waitForRequest(isPost(/^\/api\/upscale$/));
  // Held a moment, so the running state can be seen.
  await page.route("**/api/upscale", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await menu.getByRole("button", { name: /^Upscale to 8K/ }).click();
  const working = view.getByRole("button", { name: "Upscaling to 8K" });
  await expect(working).toBeDisabled();
  await expect(working).toHaveAttribute("aria-busy", "true");
  const body = (await upscale).postDataJSON();
  expect(body).toMatchObject({ model: NB3, image: id, to: "8K" });

  // It stays on Info while it runs: nothing about masks (KVEjVLrYwK).
  await expect(view.getByRole("tab", { name: "Info" })).toHaveAttribute("aria-selected", "true");
  await expect(view.getByText("Edit the mask")).toHaveCount(0);

  // Done, the new image opens on Info, titled with its tier.
  await expect(page).not.toHaveURL(new RegExp(`asset=${id}`), { timeout: 20_000 });
  await expect(page).toHaveURL(/\?asset=[0-9A-Z]{26}$/);
  await expect(view.getByRole("tab", { name: "Info" })).toHaveAttribute("aria-selected", "true");
  await expect(view.getByText(/^White vases, red berries .* · 8K$/i)).toBeVisible();
  await expect(view.getByText("Edit the mask")).toHaveCount(0);
  await expect(view.getByText("Paint over the part you want to change.")).toHaveCount(0);
  const info = view.getByRole("tabpanel", { name: "Info" });
  await expect(info).toContainText(/Upscaled from .* in two steps, to 2K and then 8K\./);
  await expect(info).toContainText("Nano Banana 3 · Upscale");
  await expect(info).toContainText("(8K)");
  await expect(view.getByRole("button", { name: /^Recreate/ })).toHaveCount(0);
});

test("an image with an SVG: the pill, the note, its files, and Download SVG as a file", async ({ page }) => {
  const token = await sessionToken(page.request);
  await api(page.request, token, "PUT", "/api/settings/keys/google", { apiKey: FAKE_KEY });
  const id = await nb3Image(page, token, unique("a poster"), { providerOptions: { fileType: "svg" } });
  await page.goto(`/image?asset=${id}`);
  const view = detail(page);
  const pill = view.getByText("SVG · text you can edit");
  await expect(pill).toBeVisible();
  await settled(page);
  expect(await drawn(pill)).toMatchObject({ radius: "8px", padding: "5px 9px 5px 9px", gap: "6px" });
  const info = view.getByRole("tabpanel", { name: "Info" });
  await expect(info).toContainText("This image has an SVG copy.");
  await expect(info).toContainText(/PNG \+ SVG \(/);
  await expect(view.getByRole("button", { name: "Download PNG" })).toBeVisible();
  const download = page.waitForEvent("download");
  await view.getByRole("button", { name: "Download SVG" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.svg$/);
  // Never drawn in the app.
  await expect(page.locator('img[src*="/files/svg/"]')).toHaveCount(0);
});
