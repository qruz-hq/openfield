import {
  type Modality,
  type ModelKey,
  type ModelListItem,
  maskEditProblem,
  modalityOf,
  type PixelSize,
  safeParseModelKey,
} from "@openfield/core";
import type { CanvasOutput } from "@openfield/core/canvas";
import type { EngineContext, NodeBlocker, PortValue, ResolvedInputs } from "./types";
import { PROMPT_JOINER } from "./types";

// Small pure helpers every node engine shares: reading text and images off resolved inputs,
// and the model checks that turn into a blocker band.

/** Upstream text parts in edge order, then the node's own text: trimmed, empties dropped. */
export function joinPrompt(parts: readonly (string | null | undefined)[]): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join(PROMPT_JOINER);
}

export function textOf(inputs: ResolvedInputs, port: string): string[] {
  return (inputs[port] ?? []).flatMap((v) => (v.kind === "text" ? [v.text] : []));
}

export type ImageValue = Extract<PortValue, { kind: "asset" | "pending" }>;

export function imagesOf(inputs: ResolvedInputs, port: string): ImageValue[] {
  return (inputs[port] ?? []).filter((v): v is ImageValue => v.kind === "asset" || v.kind === "pending");
}

/** How many images the values stand for: one per asset, the expected count for work still to come. */
export const imageCount = (values: readonly ImageValue[]): number =>
  values.reduce((sum, v) => sum + (v.kind === "asset" ? 1 : Math.max(0, v.expected)), 0);

/**
 * The images values stand for now: an asset's own, and those a node upstream has before it runs
 * again (what its card shows). An Edit node's mask is painted on one of them.
 */
export const imagesNow = (values: readonly ImageValue[]): string[] =>
  values.flatMap((v) => (v.kind === "asset" ? [v.assetId] : [...(v.current ?? [])]));

/** A Layers node's output port for one of its images: "base", or "layer-" and its place. */
export const layerPortId = (layer: { role: "base" | "layer"; zIndex: number }): string =>
  layer.role === "base" ? "base" : `layer-${layer.zIndex}`;

/**
 * The images a node hands on through one output port. A node has one image output, so all of them,
 * except a Layers node: one image per port, the base or one layer, matched by its place in the stack.
 */
export function imagesOnPort(
  made: { assetIds: readonly string[]; outputs?: readonly CanvasOutput[] } | null | undefined,
  port: string,
): string[] {
  if (!made) return [];
  const layered = made.outputs?.filter((o) => o.layer) ?? [];
  if (!layered.length) return [...made.assetIds];
  return layered.filter((o) => layerPortId(o.layer!) === port).map((o) => o.assetId);
}

/** The run plan's form of an image value. */
export const planValue = (v: ImageValue) =>
  v.kind === "asset"
    ? { kind: "asset" as const, assetId: v.assetId }
    : { kind: "node" as const, nodeId: v.nodeId, port: v.port };

/** The model a node asks for, or the default when it names none. */
export const modelKeyOf = (key: ModelKey | undefined, ctx: EngineContext): ModelKey | null =>
  key ?? ctx.defaultModel;

/**
 * Why this model can't run right now, or null when it can. A model that makes something else than
 * the node does (a video model on an image node) is as good as missing.
 */
export function modelBlocker(
  key: ModelKey | null,
  ctx: EngineContext,
  modality: Modality = "image",
): NodeBlocker | null {
  if (!key) return { kind: "model_unavailable", model: null };
  const model = ctx.model(key);
  if (model && modalityOf(model) !== modality) return { kind: "model_unavailable", model: key };
  if (!model) {
    const providerId = safeParseModelKey(key)?.providerId;
    if (providerId && ctx.companyOff?.(providerId)) return { kind: "company_off", model: key };
    return { kind: "model_unavailable", model: key };
  }
  if (!model.ready) return { kind: "no_key", model: key };
  return null;
}

/** Reference checks for images going into a model (§7.5): refused, or more than it takes. */
export function referenceBlocker(model: ModelListItem, count: number): NodeBlocker | null {
  if (count === 0) return null;
  const refs = model.capabilities.references;
  if (!refs.supported) return { kind: "references_unsupported", model: model.key };
  if (count > refs.max) return { kind: "too_many_references", model: model.key, max: refs.max };
  return null;
}

/** Blockers the person has to fix before anything can run, shown whether or not they pressed Run. */
export const STANDING_BLOCKERS: ReadonlySet<NodeBlocker["kind"]> = new Set([
  "no_key",
  "model_unavailable",
  "company_off",
  "references_unsupported",
  "too_many_references",
  "end_frame_unsupported",
  "area_edit_off",
  "mask_stale",
  "layer_input",
  "mask_edit",
  "upscale_input",
  "marks_unsupported",
  "too_many_jobs",
  "loop",
]);

/** An edit's models, in the two groups its picker lists (§0.9). Each keeps the order it came in. */
export interface EditModels {
  /** "Change only what you paint": the model takes the mask itself. Listed first. */
  masked: ModelListItem[];
  /**
   * "Redraw the whole image": the model can only change all of it, so Openfield puts back what's
   * outside the mask afterwards, unless the person turns that off.
   */
  whole: ModelListItem[];
  /**
   * "Sketch and point": every model that reads marks (capabilities.marks), whichever of the two
   * groups it's in too, which a picker lists as a group of its own. Nano Banana 3 takes a mask and
   * reads marks, so it's in both.
   */
  sketch: ModelListItem[];
}

/** Image models that can edit, those that take a mask first. Models that can't edit aren't listed. */
export function modelsForEdit(models: readonly ModelListItem[]): EditModels {
  const out: EditModels = { masked: [], whole: [], sketch: [] };
  for (const m of models) {
    if (modalityOf(m) !== "image") continue;
    if (m.capabilities.ops.inpaint) out.masked.push(m);
    else if (m.capabilities.ops.imageEdit) out.whole.push(m);
    else continue;
    if (m.capabilities.marks) out.sketch.push(m);
  }
  return out;
}

/**
 * Whether a model that takes the mask itself takes this image, by its own rules (capabilities.maskEdit,
 * as the server checks them). A model with no such rules takes any. `seeThrough`: the image has
 * transparent pixels, where that's known.
 */
export function maskEditTakes(model: ModelListItem, image: PixelSize, seeThrough = false): boolean {
  const rules = model.capabilities.ops.inpaint ? model.capabilities.maskEdit : undefined;
  return !rules || maskEditProblem(rules, image, seeThrough) === null;
}

/**
 * The model an edit starts on (§0.9): the preferred one when it takes a mask and has its key, else
 * the first usable model that takes a mask, else the first usable one that redraws the whole image,
 * unless `wholeImage` is off (approximate area edits turned off in Settings). `usable` keeps out
 * what mustn't be picked for the person, such as an early company's models. With `image`, only a
 * mask model that takes that image, while there is one.
 */
export function defaultEditModel(
  models: readonly ModelListItem[],
  preferred: ModelKey | null | undefined,
  usable: (model: ModelListItem) => boolean = (m) => m.ready,
  wholeImage = true,
  image?: PixelSize,
): ModelListItem | undefined {
  // With the image known, a mask model whose own rules turn it away (Nano Banana 3 on a large
  // photo) gives way to one that takes it. With none, the usual pick stays, and says why.
  if (image) {
    const fitting = models.filter((m) => maskEditTakes(m, image));
    const fits = defaultEditModel(fitting, preferred, usable, false);
    if (fits) return fits;
  }
  const { masked, whole } = modelsForEdit(models);
  return (
    masked.find((m) => m.key === preferred && m.ready) ??
    masked.find(usable) ??
    (wholeImage ? whole.find(usable) : undefined)
  );
}

/**
 * Models that can do what a node needs (§7.8 "Pick another model"): take its reference images.
 * The node's own model stays listed so the picker can show it, fitting or not.
 */
export function modelsFitting(
  models: readonly ModelListItem[],
  needs: { references: number },
  current?: ModelKey | null,
): ModelListItem[] {
  const images = models.filter((m) => modalityOf(m) === "image" || m.key === current);
  if (needs.references === 0) return images;
  return images.filter((m) => {
    if (m.key === current) return true;
    const refs = m.capabilities.references;
    return refs.supported && refs.max >= needs.references;
  });
}
