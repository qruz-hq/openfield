import {
  type CompositeSettings,
  KEEP_REST_SENSITIVITY,
  type KeepRestMode,
  MASK_COMPOSITE_DEFAULTS,
  MASK_COMPOSITE_MAX_PX,
  type Mark,
  type ModelKey,
  type ModelListItem,
  marksSchema,
  maskEditProblem,
  maskEditProblemText,
  type PixelSize,
  type ResolutionTier,
  type SizeSpec,
} from "@openfield/core";
import { editPricing, editsImages, estimate, type Resolved } from "@openfield/providers/manifest";
import { speedOf } from "../../engine/context-base";
import { scaleEstimate } from "../../engine/cost";
import {
  type ImageValue,
  imageCount,
  imagesNow,
  imagesOf,
  joinPrompt,
  modelBlocker,
  modelsForEdit,
  planValue,
  referenceBlocker,
  textOf,
} from "../../engine/inputs";
import type {
  EngineContext,
  EngineNode,
  FingerprintParams,
  NodeEngine,
  PortSpec,
  PortValue,
  ResolvedInputs,
  RunCall,
  RunInput,
} from "../../engine/types";
import { CARD_WIDTH, imageCardBox } from "../generate/card-size";
import { resolveFor } from "../generate/settings";
import { pinnedSeed } from "../generate/spec";
import {
  readAssetId,
  readBatch,
  readBoolean,
  readInt,
  readModel,
  readQuality,
  readRecord,
  readResolution,
  readSeed,
  readString,
  type SeedParam,
} from "../params";
import type { NodeSpec } from "../registry";

// Edit (image.edit, design nRuORN2ZyA): changes an image where its mask says, and keeps the rest.
// The image comes in on its own input, the mask is painted in the node or comes in on the Mask
// input, and words come from upstream plus the node's own. The result keeps the image's shape: the
// server asks for the base's size (an "auto" size, runner withEditSize), so there's no aspect here.
// A model that takes a mask gets it (an inpaint); one that only redraws the whole image never sees
// it. Either way the mask goes with the run, and the server puts back what's outside it afterwards
// (§0.9), as for the detail view's Edit tab.

export interface EditParams {
  model?: ModelKey;
  /** The node's own words, after anything upstream. */
  prompt: string;
  /** The mask painted in the node (a mask asset). A mask on the Mask input is used instead. */
  maskAssetId?: string;
  /** The image the painted mask was painted on. It fits only that one. */
  maskFor?: string;
  /**
   * Put the original back outside the mask ("Keep the rest of the image"). Unset: the model's own
   * default (keepsRest), off on Nano Banana 3, which leaves the rest nearly as it was.
   */
  keepOriginal?: boolean;
  /** Soften the mask's edge over this many pixels. */
  featherPx: number;
  /** Grow the mask by this many pixels first. */
  expandPx: number;
  /**
   * How readily the model's changes count as real while the rest is put back, 0 to 100. Unset is
   * the default (50), so a node saved before it hashes as it always has.
   */
  sensitivity?: number;
  /**
   * "mask" keeps exactly the mask, grown and softened, rather than following what the model really
   * changed. Unset is the smart way, so a node saved before it hashes as it always has.
   */
  keepRestMode?: KeepRestMode;
  /**
   * Spots touched up by hand after a run (Canvas / Mask window / Touch up): a short hash of the fix
   * layer its images were blended with, so what reads them goes out of date when it changes.
   */
  touchUp?: string;
  /** Unset: the model's default, as the chip shows. */
  resolution?: ResolutionTier;
  /** Unset: the model's default. */
  quality?: string;
  batch: number;
  seed: SeedParam;
  providerOptions: Record<string, unknown>;
  /**
   * Sketch & point (models that read marks): marks on the image say where, in place of a mask.
   * Absent in a saved node that paints.
   */
  mode?: EditMode;
  /** Sketch & point's marks, numbered from 1 in this order. */
  marks?: Mark[];
  /**
   * Keep the rest in Sketch & point: off by default, so the change can blend in. On, the original
   * goes back outside the area the marks cover.
   */
  sketchKeepOriginal?: boolean;
}

export type EditMode = "paint" | "sketch";

export const EDIT_PORTS: readonly PortSpec[] = [
  {
    id: "image",
    label: "canvas.nodes.ports.image",
    direction: "in",
    type: "image",
    arity: "single",
    items: "one",
    required: true,
    binding: { to: "base" },
  },
  {
    id: "mask",
    label: "canvas.nodes.ports.mask",
    direction: "in",
    type: "mask",
    arity: "single",
    items: "one",
    required: false,
    binding: { to: "mask" },
  },
  {
    id: "prompt",
    label: "canvas.nodes.ports.prompt",
    direction: "in",
    type: "text",
    arity: "single",
    items: "one",
    required: false,
    binding: { to: "prompt" },
  },
  {
    id: "input_images",
    label: "canvas.nodes.ports.referenceImages",
    direction: "in",
    type: "image",
    arity: "multi",
    items: "one",
    required: false,
    binding: { to: "references", role: "subject" },
    glyph: "images",
  },
  {
    id: "images",
    label: "canvas.nodes.ports.images",
    direction: "out",
    type: "image",
    arity: "single",
    items: "list",
    required: false,
  },
];

/**
 * Sketch & point's version of the rail: the Mask input is hidden and ignored, its slot kept. The
 * references go with the marks, as on the Edit tab; the marks stay on the image being edited.
 */
const SKETCH_PORTS: readonly PortSpec[] = EDIT_PORTS.map((p) =>
  p.id === "mask" ? { ...p, hidden: true, keepSlot: true } : p,
);

/** A saved node that sketches rather than paints, from its raw params. */
export const sketchMode = (raw: Readonly<Record<string, unknown>>): boolean => raw.mode === "sketch";

/** The rail an Edit node draws: Sketch & point hides the Mask input. */
export const editPortsOf = (params: { readonly mode?: unknown }): readonly PortSpec[] =>
  params.mode === "sketch" ? SKETCH_PORTS : EDIT_PORTS;

/** Whether the node changes what its marks point at: Sketch & point, on a model that reads marks. */
export const sketching = (p: Pick<EditParams, "mode">, model: ModelListItem | undefined): boolean =>
  p.mode === "sketch" && !!model?.capabilities.marks;

/**
 * The model an Edit node asks for, or the one edits start on when it names none. With the image's
 * size known, one whose own rules turn that image away gives way to a mask model that takes it.
 */
export const editModelKeyOf = (
  key: ModelKey | undefined,
  ctx: EngineContext,
  image?: PixelSize | null,
): ModelKey | null =>
  key ?? (image ? ctx.defaultEditModelFor?.(image) : undefined) ?? ctx.defaultEditModel ?? null;

/** The size of the one image coming in, where it's known: what picks the model for a node with none. */
export function editBaseSize(inputs: ResolvedInputs, ctx: EngineContext): PixelSize | null {
  const [only, ...rest] = editBaseNow(inputs);
  return only && rest.length === 0 ? (ctx.imageSize?.(only) ?? null) : null;
}

/** The model a run of this node uses, with what's coming in now. */
export const editModelFor = (node: EngineNode<EditParams>, inputs: ResolvedInputs, ctx: EngineContext) =>
  editModelKeyOf(node.params.model, ctx, editBaseSize(inputs, ctx));

/**
 * Whether Paint area puts the original back outside the mask: as set, else the model's own default
 * (maskEdit.keepRest), else on (§0.9).
 */
export const keepsRest = (p: Pick<EditParams, "keepOriginal">, model: ModelListItem | undefined): boolean =>
  p.keepOriginal ?? model?.capabilities.maskEdit?.keepRest ?? MASK_COMPOSITE_DEFAULTS.composite;

/** Upstream words, then the node's own. */
export const editPrompt = (node: EngineNode<EditParams>, inputs: ResolvedInputs): string =>
  joinPrompt([...textOf(inputs, "prompt"), node.params.prompt]);

/**
 * The images the image input stands for now: its own, or those its node has before it runs again.
 * A mask is made for one of them, painted in the editor or set by an agent. The editor reads the
 * same list (NodeAnalysis.baseImages), so the two never disagree on what the mask fits.
 */
export const editBaseNow = (inputs: ResolvedInputs): string[] => imagesNow(imagesOf(inputs, "image"));

/** A mask painted on `maskFor` fits only that one image coming in, alone. */
export const maskFitsBase = (maskFor: string, base: readonly string[]): boolean =>
  base.length === 1 && base[0] === maskFor;

/** The Mask input holds the node's own painted mask: nothing is connected there. */
function painted(node: EngineNode<EditParams>, inputs: ResolvedInputs): boolean {
  const [only, ...rest] = imagesOf(inputs, "mask");
  return (
    !!node.params.maskAssetId &&
    rest.length === 0 &&
    only?.kind === "asset" &&
    only.assetId === node.params.maskAssetId
  );
}

/**
 * Whether the painted mask still fits the image coming in. It was painted on one image (maskFor),
 * so over another one, or several, it would change the wrong place ("The image changed").
 */
export function paintedMaskFits(node: EngineNode<EditParams>, inputs: ResolvedInputs): boolean {
  if (!painted(node, inputs) || !node.params.maskFor) return true;
  return maskFitsBase(node.params.maskFor, editBaseNow(inputs));
}

/** The mask a run sends: none while a painted one doesn't fit the image, nor while it sketches. */
const sentMask = (node: EngineNode<EditParams>, inputs: ResolvedInputs): ImageValue[] =>
  node.params.mode === "sketch" || !paintedMaskFits(node, inputs) ? [] : imagesOf(inputs, "mask");

/** A list into the image or the Mask input runs the node once per image, as any single input does. */
const fanOutOf = (node: EngineNode<EditParams>, inputs: ResolvedInputs): number =>
  Math.max(1, imageCount(imagesOf(inputs, "image"))) * Math.max(1, imageCount(sentMask(node, inputs)));

/** The keep-the-rest settings a run sends with its mask. */
const compositeOf = (p: EditParams, model: ModelListItem | undefined): CompositeSettings => ({
  composite: keepsRest(p, model),
  expandPx: p.expandPx,
  featherPx: p.featherPx,
  sensitivity: p.sensitivity ?? MASK_COMPOSITE_DEFAULTS.sensitivity,
  ...(p.keepRestMode === "mask" && { mode: "mask" as const }),
});

/**
 * The sensitivity and mode a node hashes with: only ones moved off the default, so older nodes stay
 * cached.
 */
const hashedSensitivity = (p: EditParams) => ({
  ...(p.sensitivity !== undefined &&
    p.sensitivity !== MASK_COMPOSITE_DEFAULTS.sensitivity && { sensitivity: p.sensitivity }),
  ...(p.keepRestMode === "mask" && { mode: "mask" }),
  ...(p.touchUp && { touchUp: p.touchUp }),
});

/**
 * The size, tier and quality an edit sends. "auto" asks for the base's shape, which the server reads
 * from the base, at the tier the chip shows (the model's default until one is picked), as the Edit
 * tab sends it.
 */
function editWire(model: ModelListItem, resolved: Resolved) {
  const caps = model.capabilities;
  const size: SizeSpec = { kind: "auto" };
  return {
    size,
    ...(caps.resolution && resolved.resolution && { resolution: resolved.resolution }),
    ...(caps.quality && resolved.quality && { quality: resolved.quality }),
  };
}

function fingerprintParams(node: EngineNode<EditParams>, ctx: EngineContext): FingerprintParams {
  const p = node.params;
  const key = editModelKeyOf(p.model, ctx);
  const model = ctx.model(key);
  // The image and a connected mask count through their own fingerprints; a painted one as the
  // node's own input (inlineInputs), only while nothing is connected in its place. Growing and
  // softening only matter while the original is put back.
  const sketch = p.mode === "sketch";
  const keep = sketch ? !!p.sketchKeepOriginal : keepsRest(p, model);
  const common = {
    prompt: p.prompt.trim(),
    composite: keep ? { expandPx: p.expandPx, featherPx: p.featherPx, ...hashedSensitivity(p) } : false,
    providerOptions: p.providerOptions,
    // Only a node that sketches says so, so every node that paints hashes as it always has. The
    // marks as they're sent: a box drawn either way round is the same box.
    ...(sketch && { mode: "sketch", marks: (p.marks ?? []).map(cornerFirst) }),
  };
  if (!model) {
    return {
      params: {
        ...common,
        resolution: p.resolution ?? null,
        quality: p.quality ?? null,
        batch: p.batch,
        seed: p.seed.mode === "fixed" ? (p.seed.value ?? 0) : "random",
      },
      model: key,
      manifestVersion: null,
      cacheable: true,
    };
  }
  // Unset and "set to the default" resolve to the same values, so they hash the same.
  const resolved = resolveFor(model, p, p.batch);
  const wire = editWire(model, resolved);
  const seed = pinnedSeed(model, p.seed);
  return {
    params: {
      ...common,
      resolution: wire.resolution ?? null,
      quality: wire.quality ?? null,
      batch: resolved.batch,
      seed: seed ?? "random",
    },
    model: key,
    manifestVersion: model.manifestVersion,
    // A model with seeds gives a new image per run unless one is pinned.
    cacheable: !(model.capabilities.seed.supported && seed === null),
  };
}

export const editEngine: NodeEngine<EditParams> = {
  fingerprintParams,

  // The painted mask, while nothing is connected to the Mask input. Sketching, there's none.
  inlineInputs(node): Record<string, PortValue[]> {
    if (node.params.mode === "sketch") return {};
    const mask = node.params.maskAssetId;
    return mask ? { mask: [{ kind: "asset", assetId: mask }] } : {};
  },

  outputs(node, inputs, ctx, willRun) {
    const prompt = editPrompt(node, inputs);
    if (willRun) {
      const model = ctx.model(editModelFor(node, inputs, ctx));
      const batch = model ? resolveFor(model, node.params, node.params.batch).batch : node.params.batch;
      const expected = batch * fanOutOf(node, inputs);
      return { images: [{ kind: "pending", nodeId: node.id, port: "images", expected, prompt }] };
    }
    return {
      images: (node.result?.assetIds ?? []).map((assetId) => ({ kind: "asset" as const, assetId, prompt })),
    };
  },

  blocker(node, inputs, ctx) {
    const key = editModelFor(node, inputs, ctx);
    const stop = modelBlocker(key, ctx);
    if (stop) return stop;
    const model = ctx.model(key)!;
    // A model that can't edit is as good as missing here, as a video model is.
    if (!editsImages(model.capabilities)) return { kind: "model_unavailable", model: model.key };
    // What the person has to fix whatever else is missing comes first (STANDING_BLOCKERS).
    const sketch = node.params.mode === "sketch";
    const references = referenceBlocker(model, imageCount(imagesOf(inputs, "input_images")));
    if (references) return references;
    if (sketch) {
      if (!model.capabilities.marks) return { kind: "marks_unsupported", model: model.key };
      if (imageCount(imagesOf(inputs, "image")) === 0) return { kind: "missing_input", port: "image" };
      // Marks go without a mask: one is only made from them to put the rest back, as in the Edit tab.
      const keeps = !!node.params.sketchKeepOriginal && !!node.params.marks?.length;
      if (keeps && ctx.regionalFallback === false && !model.capabilities.ops.inpaint) {
        return { kind: "area_edit_off", model: model.key, name: model.displayName };
      }
      return editPrompt(node, inputs) ? null : { kind: "no_description" };
    }
    if (imageCount(imagesOf(inputs, "image")) === 0) return { kind: "missing_input", port: "image" };
    // A model that takes the mask itself has its own say on the image (Nano Banana 3: about 4 MP at
    // most), said before anything is painted, as the Edit tab does.
    const rules = model.capabilities.ops.inpaint ? model.capabilities.maskEdit : undefined;
    const size = rules ? editBaseSize(inputs, ctx) : null;
    const problem = rules && size ? maskEditProblem(rules, size) : null;
    if (rules && size && problem) {
      return {
        kind: "mask_edit",
        model: model.key,
        problem,
        message: maskEditProblemText(problem, rules, model.displayName, size),
      };
    }
    if (imageCount(imagesOf(inputs, "mask")) === 0) return { kind: "no_mask" };
    if (!paintedMaskFits(node, inputs)) {
      // Over several images it can't be painted again here: each would need its own.
      return editBaseNow(inputs).length > 1 ? { kind: "mask_stale", several: true } : { kind: "mask_stale" };
    }
    if (painted(node, inputs) && ctx.missing?.has(node.params.maskAssetId!)) return { kind: "missing_asset" };
    // A model that redraws the whole image takes a mask only while the rest can be put back after
    // (§0.9); with that off in Settings the server refuses it, so it's said here first.
    if (ctx.regionalFallback === false && !model.capabilities.ops.inpaint) {
      return { kind: "area_edit_off", model: model.key, name: model.displayName };
    }
    // An area to change comes before words for it, as on the Edit tab.
    if (!editPrompt(node, inputs)) return { kind: "no_description" };
    return null;
  },

  compile(node, inputs, ctx, fingerprint) {
    const key = editModelFor(node, inputs, ctx)!;
    const model = ctx.model(key)!;
    const p = node.params;
    const prompt = editPrompt(node, inputs);
    const resolved = resolveFor(model, p, p.batch);
    const base = imagesOf(inputs, "image");
    const mask = sentMask(node, inputs);
    const references = imagesOf(inputs, "input_images");
    // As the server decides (core adapterOpFor): an inpaint where the model takes the mask, else a
    // whole-image edit. The mask goes either way, so the server can put back what's outside it.
    const op = mask.length > 0 && model.capabilities.ops.inpaint ? "inpaint" : "edit";
    const wire = editWire(model, resolved);
    // Sketch & point sends its marks. Keeping the rest, the server makes the mask from them for the
    // image it edits (canvas runs.ts), so the settings go with the call and no mask comes in.
    const sketch = p.mode === "sketch";
    const marks = sketch && p.marks?.length ? p.marks.map(cornerFirst) : null;
    const settled = sketch
      ? marks && p.sketchKeepOriginal
        ? { ...compositeOf(p, model), composite: true }
        : null
      : mask.length > 0
        ? compositeOf(p, model)
        : null;
    const call: RunCall = {
      model: key,
      op,
      prompt,
      ...wire,
      batch: resolved.batch,
      seed: pinnedSeed(model, p.seed),
      ...(settled && { mask: settled }),
      ...(marks && { marks }),
      ...(Object.keys(p.providerOptions).length && { providerOptions: p.providerOptions }),
    };
    const inputsSent: RunInput[] = [
      ...(base.length
        ? [{ port: "image", to: "base" as const, arity: "single" as const, values: base.map(planValue) }]
        : []),
      ...(mask.length
        ? [{ port: "mask", to: "mask" as const, arity: "single" as const, values: mask.map(planValue) }]
        : []),
      ...(references.length
        ? [
            {
              port: "input_images",
              to: "references" as const,
              role: "subject" as const,
              arity: "multi" as const,
              values: references.map(planValue),
            },
          ]
        : []),
    ];
    const fanOut = fanOutOf(node, inputs);
    // Priced as the server prices the plan: the base and every reference are billed as images sent
    // in, the mask never is. The base is the image being edited, priced at the size asked for from
    // its shape where one image of a known size goes (a list goes at the model's default).
    const lone = base.length === 1 && base[0]!.kind === "asset" ? base[0]!.assetId : null;
    const edit = base.length
      ? editPricing(
          model,
          { assetId: lone ?? node.id, ...(lone ? ctx.imageSize?.(lone) : undefined) },
          wire.resolution,
        )
      : {};
    const once = estimate(model, {
      op,
      batch: resolved.batch,
      prompt,
      speed: speedOf(ctx, model, op),
      ...(wire.resolution && { resolution: wire.resolution }),
      ...(wire.quality && { quality: wire.quality }),
      ...edit,
      inputImages: (base.length ? 1 : 0) + imageCount(references),
    });
    return {
      ok: true,
      node: {
        item: {
          nodeId: node.id,
          type: node.type,
          typeVersion: node.typeVersion,
          fingerprint,
          model: key,
          params: fingerprintParams(node, ctx).params as Record<string, unknown>,
          inputs: inputsSent,
          calls: [call],
          cached: null,
        },
        expectedJobs: resolved.batch * fanOut,
        estimate: scaleEstimate(once, fanOut),
        fanOut,
      },
    };
  },
};

/** A box or circle top left corner first, as POST /api/edit takes it (the Edit tab's marksForApi). */
function cornerFirst(mark: Mark): Mark {
  if (mark.kind !== "box" && mark.kind !== "circle") return mark;
  const { from, to } = mark;
  return {
    ...mark,
    from: { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) },
    to: { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y) },
  };
}

/** Saved marks, read leniently: a list that doesn't fit the mark rules counts as none. */
function readMarks(value: unknown): Mark[] {
  const parsed = marksSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

export const editSpec: NodeSpec<EditParams> = {
  type: "image.edit",
  typeVersion: 1,
  label: "canvas.nodes.edit.label",
  description: "canvas.nodes.edit.description",
  keywords: ["image", "edit", "mask", "inpaint", "change", "fix", "retouch", "paint"],
  category: "edit",
  menu: { group: "image", order: 1 },
  // Some image model has to edit, with a mask or over the whole image.
  listed: (ctx) => {
    const { masked, whole } = modelsForEdit(ctx.models);
    return masked.length + whole.length > 0;
  },
  // Square until it has an image, like Generate on auto; the editor's box then follows the image.
  size: { w: CARD_WIDTH, h: CARD_WIDTH },
  resizable: false,
  imageBox: imageCardBox,
  annotation: false,
  ports: EDIT_PORTS,
  portsOf: (node) => editPortsOf(node.params),
  optionalSettings: [
    "keepOriginal",
    "mode",
    "marks",
    "sketchKeepOriginal",
    "sensitivity",
    "keepRestMode",
    "touchUp",
  ],
  // No model and no Keep the rest: a new node runs on the default for the image it gets (one that
  // takes it, Nano Banana 3 where it can) and keeps the rest as that model does, until picked.
  defaults: (ctx) => ({
    prompt: "",
    featherPx: MASK_COMPOSITE_DEFAULTS.featherPx,
    expandPx: MASK_COMPOSITE_DEFAULTS.expandPx,
    batch: ctx.defaultBatch ?? 1,
    seed: { mode: "random" },
    providerOptions: {},
  }),
  parseParams: (raw) => ({
    model: readModel(raw.model),
    prompt: readString(raw, "prompt"),
    maskAssetId: readAssetId(raw.maskAssetId),
    maskFor: readAssetId(raw.maskFor),
    ...(typeof raw.keepOriginal === "boolean" && { keepOriginal: raw.keepOriginal }),
    featherPx: readInt(raw, "featherPx", 0, MASK_COMPOSITE_MAX_PX, MASK_COMPOSITE_DEFAULTS.featherPx),
    expandPx: readInt(raw, "expandPx", 0, MASK_COMPOSITE_MAX_PX, MASK_COMPOSITE_DEFAULTS.expandPx),
    ...(raw.sensitivity !== undefined && {
      sensitivity: readInt(
        raw,
        "sensitivity",
        KEEP_REST_SENSITIVITY.min,
        KEEP_REST_SENSITIVITY.max,
        KEEP_REST_SENSITIVITY.default,
      ),
    }),
    ...(raw.keepRestMode === "mask" && { keepRestMode: "mask" as const }),
    ...(typeof raw.touchUp === "string" && /^[0-9a-f]{1,64}$/.test(raw.touchUp) && { touchUp: raw.touchUp }),
    resolution: readResolution(raw.resolution),
    quality: readQuality(raw.quality),
    batch: readBatch(raw.batch, 1),
    seed: readSeed(raw.seed),
    providerOptions: readRecord(raw.providerOptions),
    // Only a node that sketches carries these, so one that paints reads as it always has.
    ...(sketchMode(raw) && {
      mode: "sketch" as const,
      marks: readMarks(raw.marks),
      sketchKeepOriginal: readBoolean(raw, "sketchKeepOriginal", false),
    }),
  }),
  runnable: true,
  engine: editEngine,
};
