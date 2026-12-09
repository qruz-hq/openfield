// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { beforeAll, describe, expect, test } from "bun:test";
import { type ModelListItem, setFormatLocale } from "@openfield/core";
import { generateBody, generateState, resolveValues } from "@openfield/providers/manifest";
// biome-ignore lint/style/noRestrictedImports: the real manifests, so these tests follow the adapter.
import { GOOGLE_MODELS } from "../../../packages/providers/src/google/models";
import {
  advancedChanged,
  advancedFields,
  advancedRequest,
  pickFileType,
} from "../src/image/composer/advanced";
import { sketcher } from "./fixtures";

beforeAll(() => setFormatLocale("en-US"));

// Nano Banana 3 and 2.1's Advanced popover in the composer, from their real manifests.

const ready = (key: string): ModelListItem => {
  const manifest = GOOGLE_MODELS.find((m) => m.key === key);
  if (!manifest) throw new Error(`no ${key}`);
  return { ...manifest, ready: true, enabled: true };
};
const nb3 = ready("google:gemini-nano-banana-3");
const nb21 = ready("google:gemini-nano-banana-2.1");

describe("Advanced fields", () => {
  test("Nano Banana 3: Thinking, both searches, File type and Transparent background, in order", () => {
    const fields = advancedFields(nb3.capabilities);
    expect(fields.map((f) => [f.kind, f.label])).toEqual([
      ["segmented", "Thinking"],
      ["switch", "Search the web"],
      ["switch", "Search images"],
      ["fileType", "File type"],
      ["transparent", "Transparent background"],
    ]);
    const thinking = fields[0];
    expect(thinking?.kind === "segmented" && thinking.options.map((o) => o.label)).toEqual([
      "Minimal",
      "Medium",
      "High",
    ]);
    expect(thinking?.kind === "segmented" && thinking.value).toBe("medium");
    const file = fields[3];
    expect(file?.kind === "fileType" && file.options.map((o) => o.label)).toEqual([
      "JPEG",
      "PNG",
      "SVG with editable text",
    ]);
    expect(file?.kind === "fileType" && file.value).toBe("png");
    expect(advancedChanged(nb3.capabilities)).toBe(0);
  });

  test("Nano Banana 2.1 has no File type or transparency", () => {
    expect(advancedFields(nb21.capabilities).map((f) => f.label)).toEqual([
      "Thinking",
      "Search the web",
      "Search images",
    ]);
  });

  test("an SVG locks Thinking at High and turns off the searches and transparency, saying why", () => {
    const options = { fileType: "svg", imageSearch: true, thinking: "minimal" };
    const fields = advancedFields(nb3.capabilities, options, { background: "transparent" });
    const by = Object.fromEntries(fields.map((f) => [f.id, f]));
    expect(by.thinking).toMatchObject({
      value: "high",
      locked: true,
      description: "SVG files always think at High.",
    });
    expect(by.imageSearch).toMatchObject({
      value: false,
      locked: true,
      description: "Not available with SVG.",
    });
    expect(by.background).toMatchObject({
      value: false,
      locked: true,
      description: "Not available with SVG.",
    });
    expect(by.fileType).toMatchObject({
      value: "svg",
      description: "A layered file where you can change the words. A PNG copy goes to your library.",
    });
    // The run sends the SVG alone: the adapter thinks hard and searches nothing for it.
    expect(advancedRequest(nb3.capabilities, options, { background: "transparent" })).toEqual({
      providerOptions: { fileType: "svg" },
    });
  });

  test("a related set's switch stays on the Images chip", () => {
    expect(advancedFields(sketcher.capabilities, {}, {}, ["relatedSet"])).toEqual([]);
    expect(advancedRequest(sketcher.capabilities, { relatedSet: true }, {}, ["relatedSet"])).toEqual({
      providerOptions: {},
    });
  });
});

describe("what a run sends", () => {
  test("transparent sends the background and no format: it always comes back as a PNG", () => {
    const sent = advancedRequest(nb3.capabilities, { imageSearch: true }, { background: "transparent" });
    expect(sent).toEqual({ providerOptions: { imageSearch: true }, background: "transparent" });
    expect(advancedChanged(nb3.capabilities, { imageSearch: true }, { background: "transparent" })).toBe(2);
    const body = generateBody(
      nb3,
      resolveValues(nb3.capabilities, {}, 1),
      "a bottle",
      "01K0000000000000000000000A",
      [],
      sent.providerOptions,
      {
        background: "transparent",
      },
    );
    expect(body).toMatchObject({ background: "transparent", providerOptions: { imageSearch: true } });
    expect(body.output).toBeUndefined();
  });

  test("JPEG is the output format, and picking it turns transparency off", () => {
    const picked = pickFileType("jpeg", { background: "transparent" });
    expect(picked).toEqual({ svg: false, request: { output: "jpeg" } });
    expect(advancedRequest(nb3.capabilities, { fileType: "png" }, picked.request)).toEqual({
      providerOptions: {},
      output: { format: "jpeg" },
    });
    expect(advancedChanged(nb3.capabilities, { fileType: "png" }, picked.request)).toBe(1);
  });

  test("an SVG is priced as one: the PNG preview, the SVG's text and high thinking", () => {
    const resolved = resolveValues(nb3.capabilities, { resolution: "1K" }, 1);
    const plain = generateState({ model: nb3, anyReady: true, prompt: "a poster", resolved });
    const svg = generateState({
      model: nb3,
      anyReady: true,
      prompt: "a poster",
      resolved,
      providerOptions: { fileType: "svg" },
    });
    if (plain.kind !== "ready" || svg.kind !== "ready") throw new Error("not ready");
    expect(svg.estimate?.max ?? 0).toBeGreaterThan((plain.estimate?.max ?? 0) * 2);
    expect(svg.estimate?.breakdown?.map((b) => b.part)).toEqual(
      expect.arrayContaining(["images", "text", "thinking"]),
    );
  });
});
