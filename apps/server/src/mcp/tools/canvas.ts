import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  applyOps,
  fromDocument,
  LIST_MAX,
  layersSpec,
  lockProblem,
  NODE_LIMITS,
  PROMPT_MAX,
  specRegistry,
  TAKES_MAX,
  TAKES_MIN,
} from "@openfield/canvas";
import {
  ASPECT_RATIOS,
  BATCH_MAX,
  CANVAS_EDGE_KINDS,
  GENERATE_PROMPT_MAX,
  LAYERS_MAX,
  MASK_COMPOSITE_MAX_PX,
  marksSchema,
  t,
} from "@openfield/core";
import { type CanvasEdit, canvasEditSchema } from "@openfield/core/canvas";
import { getAsset, getCanvas } from "@openfield/db";
import { z } from "zod";
import { readDocument } from "../../canvas/documents";
import { serverEngineContext } from "../../canvas/engine-context";
import { ApiFailure } from "../../http/errors";
import {
  actorOf,
  canvasField,
  canvasPreviews,
  canvasUrl,
  describeCanvas,
  lastSeen,
  marksTarget,
  maskTarget,
  reading,
  resolveCanvas,
  restoreOps,
  saw,
} from "../canvas";
import { settleKeepRest } from "../keep-rest";
import { guarded, Refusal, reply, type ToolContext } from "../kit";
import { IMAGE_REF_HINT, MASK_RULE, resolveMask } from "../refs";
import { changesSince } from "../since";

// Building canvases: find, make, read, change, and go back to an earlier version. Every change goes
// through the canvas service as the agent, so open tabs show it as it happens, with the agent's name
// on the nodes it touched, and the canvas is saved as a version before the agent's first change.

const MAX_PREVIEWS = 8;

/** What each node type's settings mean, for list_node_types. Types not listed have none worth setting. */
const SETTINGS: Partial<Record<string, Record<string, string>>> = {
  prompt: { text: `The words it hands on to what it's connected to. At most ${PROMPT_MAX} characters.` },
  "image.upload": { assetIds: "Library image ids. Bring a file or web image in with import_image first." },
  "image.asset": { assetIds: "Library image ids, from search_assets." },
  "image.generate": {
    model:
      'A model key from list_models, such as "google:gemini-3-pro-image". Leave out for the default model.',
    prompt: `Its own prompt. A connected Prompt node's text comes first, then this; together at most ${GENERATE_PROMPT_MAX} characters.`,
    aspect: 'Shorthand for size: an aspect ratio such as "1:1", "3:4" or "16:9".',
    size: '{"kind":"aspect","ratio":"16:9"}, {"kind":"pixels","width":1024,"height":1536} or {"kind":"auto"}.',
    resolution: 'A resolution tier the model lists, such as "1K" or "2K".',
    quality: "A quality id the model lists in list_models.",
    batch: `How many images, 1 to ${BATCH_MAX}. Each is billed.`,
    seed: '{"mode":"random"} or {"mode":"fixed","value":42}, for models that take seeds.',
    providerOptions:
      'The model\'s own settings, by the ids under options in list_models, such as {"thinking":"high","grounding":true} or {"fileType":"svg"} for a layered SVG with editable text on Nano Banana 3.',
    background:
      '"transparent" for a transparent background, on models with transparent: true in list_models. It comes back as a PNG.',
    output: '"png" or "jpeg", a format the model lists. Leave out for the model\'s own.',
  },
  "image.edit": {
    model:
      "A model key from list_models that can edit an image. One with masks: true takes the mask itself; any other edits the whole image, then Openfield keeps the rest of the image (keepOriginal). Leave out to use the default for the image it gets: Nano Banana 3 when its key is there and the image is within its maskLimits, else another model that takes a mask.",
    prompt: `What to change. A connected Prompt node's text comes first, then this; together at most ${GENERATE_PROMPT_MAX} characters.`,
    maskAssetId:
      "The mask for the image on its image input: where that image may change. Set it with set_node_mask, which saves it for that image. A mask connected to its mask input is used instead.",
    maskFor: "The image the mask was made for, which set_node_mask sets. The mask fits only that image.",
    keepOriginal:
      "Keep the rest of the image. true: keep the original wherever the model didn't really change it, starting from the mask. false keeps the model's whole result. Leave out for the model's own default: on for most, off on Nano Banana 3 (keepRestByDefault in list_models), which changes only the painted area itself.",
    keepRestMode:
      '"smart" (default): follow what the model really changed, so changes that spill out of the mask stay, and grain or colour drift doesn\'t. "mask": keep exactly the mask, grown and softened.',
    sensitivity: `"smart" only: 0 to 100, how readily the model's small changes count as real. Higher keeps more of them. Default 50.`,
    expandPx: `Grow the area to change by this many pixels first, 0 to ${MASK_COMPOSITE_MAX_PX}.`,
    featherPx: `Blend the edit into the original over this many more pixels, 0 to ${MASK_COMPOSITE_MAX_PX}.`,
    resolution:
      'A resolution tier the model lists, such as "1K" or "2K". The result always keeps the image\'s shape.',
    quality: "A quality id the model lists in list_models.",
    batch: `How many images, 1 to ${BATCH_MAX}. Each is billed.`,
    seed: '{"mode":"random"} or {"mode":"fixed","value":42}, for models that take seeds.',
    mode: '"sketch" for Sketch & point, on models whose list_models entry has marks: marks on the image say where to change, in place of a mask, and its mask input is ignored. Reference images connected to it are sent too, as image 2 and up. Leave out (or null) to paint a mask.',
    marks:
      "Sketch & point: the marks, set with set_node_marks. Without marks the prompt alone says what to change.",
    sketchKeepOriginal:
      "Sketch & point: true keeps the original wherever the model didn't really change it, starting from the area the marks cover. false (default) keeps the model's whole result, so the change can blend in.",
  },
  "image.layers": {
    model:
      'A model key from list_models that separates layers (layers: true), such as "google:gemini-nano-banana-3" or "byteplus:dola-seedream-5-0-pro-260628". Leave out for the default.',
    prompt: "Optional: which parts to separate, in words. Empty lets the model pick the main parts.",
    size: '"auto" (the image\'s own size) or a size the model lists under layers.sizes, such as "1K" or "2K".',
    maxLayers: `How many layers a run makes, on models with layers.choose in list_models, from choose.min to choose.max (at most ${LAYERS_MAX}). Seedream counts them besides the base, 16 by default. Nano Banana 3 (layers.countsBase) counts its background too: 3 to 6, 4 by default, and may return one more or one fewer. Each layer is billed, so the price goes up with it. Other models ignore it and make up to 16.`,
  },
  "image.upscale": {
    model:
      'A model key from list_models that upscales (upscale in its entry), such as "google:gemini-nano-banana-3". Leave out for the first that can.',
    to: '"2K", "4K" or "8K": the size it comes out at, one of the model\'s upscale tiers. Default the model\'s. 8K from a small image goes through 2K first, priced as both.',
  },
  "image.variations": {
    strategy:
      '"same-prompt" (count new takes), "prompt-list" (one image per line of prompts) or "model-list" (one per model).',
    count: `New takes: how many, ${TAKES_MIN} to ${TAKES_MAX}.`,
    prompts: `prompt-list: the lines, at most ${LIST_MAX}, each at most ${PROMPT_MAX} characters.`,
    models: `model-list: model keys, one image each, at most ${LIST_MAX}.`,
    model: "same-prompt and prompt-list: the model. Leave out for the default.",
    aspect: "Shorthand for size, as on Generate.",
  },
  note: { text: "The note's text." },
  text: { text: "The text." },
  shape: { shape: '"rectangle" or "ellipse".', text: "Text inside it." },
};

/** How an Edit node's keep-the-rest settings work after it ran, for list_node_types. */
const EDIT_KEEP_REST_NOTE =
  "Once an Edit node has run, changing only keepOriginal, sketchKeepOriginal, keepRestMode, sensitivity, expandPx or featherPx is free: the node stays done and the nodes after it go out of date. Its images are blended again in place; turned off, it shows the model's own results, saved as new images, and turned back on it shows its kept edits again.";

/** How a Layers node's outputs work, for list_node_types. */
const LAYERS_OUTPUTS_NOTE = `One output per layer its last run made: "layer-N" is the layer at place N in the stack, N from 1 to ${LAYERS_MAX} (a higher N sits on top), and "base" is the base. get_canvas lists the ones it has, with the name the model gave each and, on a text layer, the words on it with their font and colour. Connect by port, as "l.layer-2"; before a run any place can be connected. A run that makes fewer layers keeps the connection, but that port hands on nothing until a run makes that layer again, and what reads it waits.`;

// Edits

/** "node.port" or "node": the port is left to the canvas when it's plain which one fits. */
const endField = z
  .string()
  .min(1)
  .max(130)
  .describe(
    'A node, as "nodeId.port" or just "nodeId" when only one port fits. The node can be an `as` name from the same batch.',
  );

/** The friendly form of connect: { connect: "p.text", to: "g.prompt" }. */
const connectShorthand = z.object({
  connect: endField.describe('Where the connection starts: "nodeId.outputPort" or "nodeId".'),
  to: endField.describe('Where it ends: "nodeId.inputPort" or "nodeId".'),
  kind: z.enum(CANVAS_EDGE_KINDS).optional(),
});

/** Node ids and aliases never contain a dot, so the first dot splits node from port. */
function splitEnd(end: string): { node: string; handle?: string } {
  const dot = end.indexOf(".");
  return dot < 0 ? { node: end } : { node: end.slice(0, dot), handle: end.slice(dot + 1) };
}

export function connectEdit(from: string, to: string, kind?: (typeof CANVAS_EDGE_KINDS)[number]): CanvasEdit {
  const source = splitEnd(from);
  const target = splitEnd(to);
  return {
    op: "connect",
    source: source.node,
    ...(source.handle && { sourceHandle: source.handle }),
    target: target.node,
    ...(target.handle && { targetHandle: target.handle }),
    ...(kind && { kind }),
  };
}

/** `aspect: "16:9"` is shorthand for the size setting. */
function withSize(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!params || typeof params.aspect !== "string") return params;
  const { aspect, ...rest } = params;
  if (!(ASPECT_RATIOS as readonly string[]).includes(aspect)) {
    throw new Refusal(
      `"${aspect}" isn't an aspect ratio Openfield knows. Try one like "1:1", "3:4" or "16:9".`,
    );
  }
  return { ...rest, size: aspect === "auto" ? { kind: "auto" } : { kind: "aspect", ratio: aspect } };
}

function tidy(edit: CanvasEdit): CanvasEdit {
  if (edit.op === "add_node" || edit.op === "update_node") {
    const params = withSize(edit.params);
    return params === undefined ? edit : { ...edit, params };
  }
  return edit;
}

const CREATED_SHOWN = 24;

/** New node ids by name, or for a big batch the first few: get_canvas has the rest. */
function compactCreated(aliases: Record<string, string>) {
  const all = Object.entries(aliases);
  if (all.length === 0) return {};
  if (all.length <= CREATED_SHOWN) return { created: aliases };
  return {
    created: Object.fromEntries(all.slice(0, CREATED_SHOWN)),
    createdCount: all.length,
    createdNote: "Only the first are listed; get_canvas has every node's id.",
  };
}

/**
 * Applies edits as the agent to the canvas as it is now, and answers with what changed, and what
 * had changed since the agent last read it. With onlyIfUnchanged, a canvas that changed since is
 * left alone. A refused edit says which one, in the words `label` gives it ("edit 3", "nodes[1]").
 */
export async function applyEdits(
  ctx: ToolContext,
  canvasRef: string,
  edits: CanvasEdit[],
  opts: {
    graphVersion?: number | undefined;
    onlyIfUnchanged?: boolean | undefined;
    label?: (index: number) => string;
    /** Answer with the counts and new ids only, not every changed node: skips describing the canvas. */
    compact?: boolean;
  } = {},
) {
  const canvas = resolveCanvas(ctx, canvasRef);
  const label = opts.label ?? ((i: number) => `edit ${i}`);
  const row = getCanvas(ctx.svc.db, canvas.id);
  const before = lastSeen(ctx, canvas.id, opts.graphVersion);
  const since = row && before ? changesSince(before, readDocument(row.graph)) : null;
  let expected: number | undefined;
  if (opts.onlyIfUnchanged) {
    expected = opts.graphVersion ?? ctx.seen.get(canvas.id)?.graphVersion;
    if (expected === undefined) throw new Refusal(t("canvas.agents.staleUnknown"));
    if (row && row.graphVersion !== expected) {
      throw new Refusal(
        [t("canvas.agents.stale"), since, t("canvas.agents.staleNext")].filter(Boolean).join(" "),
      );
    }
  }
  const was = row && readDocument(row.graph);
  let result: ReturnType<typeof ctx.svc.canvases.edit>;
  try {
    result = ctx.svc.canvases.edit(canvas.id, edits.map(tidy), actorOf(ctx), {
      ...(expected !== undefined && { graphVersion: expected }),
    });
  } catch (error) {
    const index = error instanceof ApiFailure ? /^edits\.(\d+)$/.exec(error.field ?? "")?.[1] : undefined;
    if (index !== undefined && error instanceof ApiFailure) {
      throw new Refusal(
        [`${label(Number(index))}: ${error.userMessage ?? error.message} Nothing was changed.`, since]
          .filter(Boolean)
          .join(" "),
      );
    }
    throw error;
  }
  // Only how an Edit node keeps the rest changed: its images are blended again, for free.
  const keepRest = was ? await settleKeepRest(ctx, canvas.id, was, result.touched) : [];
  if (opts.compact) {
    const now = getCanvas(ctx.svc.db, canvas.id);
    if (now) saw(ctx, canvas.id, now.graphVersion, readDocument(now.graph));
    return reply({
      canvasId: canvas.id,
      url: canvasUrl(ctx, canvas.id),
      graphVersion: result.graphVersion,
      edits: edits.length,
      touched: result.touched.length,
      ...(since && { since }),
      ...compactCreated(result.aliases),
      ...(result.versionId && {
        versionSaved: `Saved the canvas as a version first ("${t("canvas.agents.versionLabel", { name: ctx.session.client })}"), so the person can go back.`,
      }),
      ...(result.notes?.length && { nudged: [...result.notes, t("canvas.agents.exactHint")] }),
      ...(keepRest.length && { keepRest }),
      ...(result.touched.length === 0 && { note: "Nothing needed changing." }),
    });
  }
  const { view, doc } = await describeCanvas(ctx, canvas.id);
  saw(ctx, canvas.id, view.graphVersion, doc);
  const touched = new Set(result.touched);
  return reply({
    canvasId: canvas.id,
    graphVersion: result.graphVersion,
    ...(since && { since }),
    ...(Object.keys(result.aliases).length > 0 && { created: result.aliases }),
    ...(result.versionId && {
      versionSaved: `Saved the canvas as a version first ("${t("canvas.agents.versionLabel", { name: ctx.session.client })}"), so the person can go back.`,
    }),
    changed: view.nodes.filter((n) => touched.has(n.id)),
    ...(result.notes?.length && { nudged: [...result.notes, t("canvas.agents.exactHint")] }),
    ...(keepRest.length && { keepRest }),
    ...(result.touched.length === 0 && { note: "Nothing needed changing." }),
  });
}

const graphVersionField = z
  .int()
  .min(1)
  .optional()
  .describe(
    "The graphVersion you read, for onlyIfUnchanged and for what changed since. Leave out to use the one you last read here.",
  );

const onlyIfUnchangedField = z
  .boolean()
  .optional()
  .describe(
    "true: apply nothing if the canvas changed since your last read. Default false: the edits apply to the canvas as it is now, as long as every node they name is still there, and the answer says what changed since your last read.",
  );

const addNodeFields = canvasEditSchema.options[0].omit({ op: true }).shape;

export function canvasTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_canvases",
    {
      title: "List canvases",
      description:
        "The person's canvases, newest change first, with which one is open in Openfield now. Can list the templates a canvas can start from.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Only canvases whose name has these words."),
        templates: z.boolean().optional().describe("Also list templates, for create_canvas."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "list_canvases", async ({ query, templates }) => {
      const active = ctx.svc.presence.active()?.canvasId ?? null;
      const canvases = ctx.svc.canvases.list(query).map((c) => ({
        canvasId: c.id,
        name: c.name,
        nodes: c.nodeCount,
        updatedAt: c.updatedAt,
        url: canvasUrl(ctx, c.id),
        ...(c.id === active && { active: true }),
      }));
      return reply({
        canvases,
        ...(templates && {
          templates: ctx.svc.canvases
            .listTemplates()
            .map((tpl) => ({ templateId: tpl.id, name: tpl.name, nodes: tpl.nodeCount })),
        }),
      });
    }),
  );

  server.registerTool(
    "create_canvas",
    {
      title: "Make a canvas",
      description:
        "Makes a new canvas, blank or from a template (list_canvases with templates: true). show: true opens it in the person's Openfield tab.",
      inputSchema: {
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Its name. Default: Untitled, or the template's name."),
        templateId: z.string().optional().describe("Start from this template."),
        show: z.boolean().optional().describe("Open it in the person's Openfield tab. Default false."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(ctx, "create_canvas", async ({ name, templateId, show }) => {
      const detail = ctx.svc.canvases.create({ ...(name && { name }), ...(templateId && { templateId }) });
      const tabId = show ? ctx.svc.presence.navigate({ kind: "canvas", id: detail.id }) : null;
      const { view, doc } = await describeCanvas(ctx, detail.id);
      saw(ctx, detail.id, view.graphVersion, doc);
      return reply({ ...view, ...(show && { shown: tabId !== null }) });
    }),
  );

  server.registerTool(
    "get_canvas",
    {
      title: "Read a canvas",
      description:
        "What's on a canvas: every node with its id, type, title, box (x, y, w, h in canvas coordinates, at the size it shows), the frame it's in (parentId) and main settings; whether each image node is done, out of date, failed or needs something; the images it made; and the connections as \"node.port\" pairs. Your edits apply to the canvas as it is when they arrive, and their answer says what changed since you read it.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        previews: z
          .boolean()
          .optional()
          .describe(`Include previews of up to ${MAX_PREVIEWS} of its images. Default false.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "get_canvas", async ({ canvas: ref, previews }) => {
      const canvas = resolveCanvas(ctx, ref);
      const { view, doc } = await describeCanvas(ctx, canvas.id);
      saw(ctx, canvas.id, view.graphVersion, doc);
      reading(ctx, canvas.id);
      return reply(view, previews ? await canvasPreviews(ctx, view, MAX_PREVIEWS) : []);
    }),
  );

  server.registerTool(
    "rename_canvas",
    {
      title: "Rename a canvas",
      description: "Renames a canvas. Its image folder follows the new name.",
      inputSchema: { canvas: z.string().describe(canvasField), name: z.string().trim().min(1).max(200) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "rename_canvas", ({ canvas, name }) =>
      applyEdits(ctx, canvas, [{ op: "rename_canvas", name }]),
    ),
  );

  server.registerTool(
    "duplicate_canvas",
    {
      title: "Copy a canvas",
      description: "Makes a copy of a canvas, with its nodes, settings and results.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('A name for the copy. Default: "<name> copy".'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(ctx, "duplicate_canvas", async ({ canvas: ref, name }) => {
      const copy = ctx.svc.canvases.duplicate(resolveCanvas(ctx, ref).id);
      if (name) ctx.svc.canvases.edit(copy.id, [{ op: "rename_canvas", name }], actorOf(ctx));
      const { view, doc } = await describeCanvas(ctx, copy.id);
      saw(ctx, copy.id, view.graphVersion, doc);
      return reply(view);
    }),
  );

  server.registerTool(
    "delete_canvas",
    {
      title: "Delete a canvas",
      description:
        "Deletes a canvas and its versions for good, and stops its runs. The images it made stay in the library. Ask the person first.",
      inputSchema: { canvas: z.string().describe(canvasField) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guarded(ctx, "delete_canvas", async ({ canvas: ref }) => {
      const canvas = resolveCanvas(ctx, ref);
      ctx.svc.canvasRuns.forgetCanvas(canvas.id);
      ctx.svc.canvases.remove(canvas.id);
      return reply({ deleted: canvas.id, name: canvas.name, note: "Its images are still in the library." });
    }),
  );

  server.registerTool(
    "list_versions",
    {
      title: "Canvas versions",
      description:
        "A canvas's saved versions, newest first: ones the person or an agent saved, and automatic ones.",
      inputSchema: { canvas: z.string().describe(canvasField) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "list_versions", async ({ canvas: ref }) => {
      const canvas = resolveCanvas(ctx, ref);
      reading(ctx, canvas.id);
      const versions = ctx.svc.canvases.versions(canvas.id).map((v) => ({
        versionId: v.id,
        label: v.label,
        kind: v.kind,
        createdAt: v.createdAt,
        nodes: v.nodeCount,
      }));
      return reply({ canvasId: canvas.id, versions });
    }),
  );

  server.registerTool(
    "save_version",
    {
      title: "Save a version",
      description: "Saves the canvas as it is now as a named version, to come back to later.",
      inputSchema: { canvas: z.string().describe(canvasField), label: z.string().trim().min(1).max(120) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(ctx, "save_version", async ({ canvas: ref, label }) => {
      const canvas = resolveCanvas(ctx, ref);
      const version = ctx.svc.canvases.createVersion(canvas.id, { label });
      return reply({ canvasId: canvas.id, versionId: version.id, label: version.label });
    }),
  );

  server.registerTool(
    "restore_version",
    {
      title: "Go back to a version",
      description:
        "Puts a canvas back the way a saved version had it. What's there now is saved as a version first, so nothing is lost. Open tabs show the change as it happens. Refused when it would change, move or remove a locked node.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        versionId: z.string().describe("From list_versions."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "restore_version", async ({ canvas: ref, versionId }) => {
      const canvas = resolveCanvas(ctx, ref);
      const version = ctx.svc.canvases.version(canvas.id, versionId);
      const actor = actorOf(ctx);
      const row = ctx.svc.canvases.get(canvas.id);
      const { slice } = fromDocument(readDocument(row.graph));
      const ops = restoreOps(slice, version.graph);
      // A restore that would change a locked node is refused before any version is saved.
      const locked = lockProblem(slice, applyOps(slice, ops).doc, specRegistry);
      if (locked)
        throw new Refusal(`${locked.message} Restoring that version would change it, so nothing changed.`);
      // This session's first change saves "Before <agent>" on its own; a later one saves what's
      // there now, like the editor's own restore does.
      if (ctx.svc.canvases.saveAgentVersion(canvas.id, actor) === null) {
        ctx.svc.canvases.createVersion(canvas.id, {
          label: t("canvas.agents.versionLabel", { name: ctx.session.client }),
        });
      }
      const result = ctx.svc.canvases.applyOps(canvas.id, ops, actor, { graphVersion: row.graphVersion });
      const { view, doc } = await describeCanvas(ctx, canvas.id);
      saw(ctx, canvas.id, view.graphVersion, doc);
      return reply({
        restored: versionId,
        label: version.label,
        graphVersion: result.graphVersion,
        canvas: view,
      });
    }),
  );

  server.registerTool(
    "list_node_types",
    {
      title: "Node types",
      description:
        "Every kind of node a canvas can have: what it does, its input and output ports (for connect), its settings, their defaults and their limits, and the size a new one takes.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "list_node_types", async () => {
      const engine = serverEngineContext(ctx.svc);
      const types = specRegistry.all().map((spec) => ({
        type: spec.type,
        name: t(spec.label),
        about: t(spec.description),
        makesImages: spec.runnable,
        ...(spec.annotation && { forLayout: true }),
        inputs: specRegistry.ports(spec.type, "in").map((p) => ({
          port: p.id,
          takes: p.type,
          ...(p.arity === "multi" && { many: true }),
          ...(p.required && { required: true }),
        })),
        // A Layers node has a port per place in the stack: named by pattern, not 100 times over.
        outputs:
          spec.type === layersSpec.type
            ? [
                { port: `layer-N (N 1 to ${LAYERS_MAX})`, gives: "image" },
                { port: "base", gives: "image" },
              ]
            : specRegistry.ports(spec.type, "out").map((p) => ({ port: p.id, gives: p.type })),
        ...(spec.type === layersSpec.type && { outputsNote: LAYERS_OUTPUTS_NOTE }),
        ...(spec.type === "image.edit" && { keepRestNote: EDIT_KEEP_REST_NOTE }),
        settings: SETTINGS[spec.type] ?? {},
        defaults: spec.defaults(engine),
        ...(spec.size && { size: spec.size }),
        ...(spec.imageBox && { sizedBy: t("canvas.agents.imageCardSize") }),
        ...(spec.type in NODE_LIMITS && { limits: NODE_LIMITS[spec.type as keyof typeof NODE_LIMITS] }),
      }));
      return reply({
        types,
        note: 'Connect an output to an input that takes the same kind ("text" to "text", "image" to "image").',
        locked:
          "Any node can be locked by the person (locked: true in get_canvas), and a locked frame locks everything in it. A locked node keeps its images and never runs again; the nodes after it use those images. You can read a locked node and connect to it, but not change, move, run, delete, lock or unlock it. Only the person can unlock it.",
      });
    }),
  );

  server.registerTool(
    "edit_canvas",
    {
      title: "Change a canvas",
      description:
        "Applies a batch of edits in one go: all of them, or none if one is refused (the answer says which). Each edit is one of: " +
        'add_node {as?, type, params?, title?, position?, exact?, parentId?, near?}, update_node {id, params?, title?, collapsed?, size?}, move_node {id, position?, exact?, parentId?}, remove_nodes {ids}, connect {source, sourceHandle?, target, targetHandle?}, disconnect {edgeId | source/target}, rename_canvas {name}; or the short form {connect: "p.text", to: "g.prompt"}. ' +
        "`as` names a new node so later edits in the batch can use it. Leave position out and the node is placed next to what it connects to, clear of the rest at its real size. A position that lands on another node moves to the nearest free spot and the answer says so; exact: true keeps it. Frames grow to hold what goes in them. Settings have limits (list_node_types gives them, and titles are at most 200 characters); a batch that goes past one is refused and says which, so nothing is cut short or left unable to run. The person sees each change in open tabs as it lands.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        edits: z
          .array(z.union([canvasEditSchema, connectShorthand]))
          .min(1)
          .max(500),
        onlyIfUnchanged: onlyIfUnchangedField,
        graphVersion: graphVersionField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(ctx, "edit_canvas", ({ canvas, edits, graphVersion, onlyIfUnchanged }) =>
      applyEdits(
        ctx,
        canvas,
        edits.map((e) =>
          "connect" in e && typeof e.connect === "string"
            ? connectEdit(e.connect, e.to, e.kind)
            : (e as CanvasEdit),
        ),
        { graphVersion, onlyIfUnchanged },
      ),
    ),
  );

  server.registerTool(
    "add_nodes",
    {
      title: "Add nodes",
      description:
        'Adds nodes, and optionally connects them, in one go. Give each an `as` name to connect it: connections: [{from: "p.text", to: "g.prompt"}]. Types and settings: list_node_types.',
      inputSchema: {
        canvas: z.string().describe(canvasField),
        nodes: z.array(z.object(addNodeFields)).min(1).max(100),
        connections: z
          .array(z.object({ from: endField, to: endField }))
          .max(200)
          .optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(ctx, "add_nodes", ({ canvas, nodes, connections = [] }) =>
      applyEdits(
        ctx,
        canvas,
        [
          ...nodes.map((n): CanvasEdit => ({ op: "add_node", ...n })),
          ...connections.map((c) => connectEdit(c.from, c.to)),
        ],
        { label: (i) => (i < nodes.length ? `nodes[${i}]` : `connections[${i - nodes.length}]`) },
      ),
    ),
  );

  server.registerTool(
    "connect",
    {
      title: "Connect two nodes",
      description:
        'Connects an output to an input: from "nodeId.port" to "nodeId.port". Leave a port out when only one fits.',
      inputSchema: { canvas: z.string().describe(canvasField), from: endField, to: endField },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "connect", ({ canvas, from, to }) =>
      applyEdits(ctx, canvas, [connectEdit(from, to)], { label: () => "The connection" }),
    ),
  );

  server.registerTool(
    "update_node",
    {
      title: "Change a node",
      description:
        "Changes a node's settings (only the keys given; null removes one), title, size, or folds it.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        ...canvasEditSchema.options[1].omit({ op: true }).shape,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "update_node", ({ canvas, ...edit }) =>
      applyEdits(ctx, canvas, [{ op: "update_node", ...edit }], { label: () => `Node ${edit.id}` }),
    ),
  );

  server.registerTool(
    "set_node_mask",
    {
      title: "Give an Edit node its mask",
      description:
        "Sets the area an Edit node changes, as painting its mask in Openfield does. The mask is saved for the one image on the node's image input now, so connect that first, and set the mask again if that image changes. " +
        `${MASK_RULE} A mask connected to the node's mask input is used instead of one set here.`,
      inputSchema: {
        canvas: z.string().describe(canvasField),
        id: z.string().describe("The Edit node's id."),
        mask: z
          .string()
          .nullable()
          .describe(
            `A saved mask's id, or an image to save as one: ${IMAGE_REF_HINT.toLowerCase()} null takes the mask off.`,
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guarded(ctx, "set_node_mask", async ({ canvas: ref, id, mask }) => {
      const canvas = resolveCanvas(ctx, ref);
      const target = await maskTarget(ctx, canvas.id, id);
      let params: Record<string, unknown> = { maskAssetId: null, maskFor: null };
      if (mask !== null) {
        if (target.wiredFrom) {
          throw new Refusal(
            `${target.title} uses the mask from ${target.wiredFrom}, connected to its mask input. Disconnect that first to give it its own.`,
          );
        }
        if ("why" in target.base) throw new Refusal(target.base.why);
        const base = getAsset(ctx.svc.db, target.base.assetId);
        if (!base) throw new Refusal("The image on its image input isn't in the library any more.");
        const saved = await resolveMask(ctx, mask, base);
        params = { maskAssetId: saved.id, maskFor: base.id };
      }
      return applyEdits(ctx, canvas.id, [{ op: "update_node", id, params }], { label: () => `Node ${id}` });
    }),
  );

  server.registerTool(
    "set_node_marks",
    {
      title: "Give an Edit node its marks",
      description:
        "Puts an Edit node in Sketch & point and sets its marks, as marking the image in Openfield does: points, boxes, circles, freehand lines and arrows on the image it edits, each with an optional note, material and colour, numbered from 1 in this order. The colour only sets how the mark shows in Openfield and isn't sent to the model: put a colour change in the note. Only for models whose list_models entry has marks. " +
        "Coordinates are fractions of the image: x and y from 0 at the top left to 1 at the bottom right. Marks go on the image being edited (image 1); its mask input is ignored while it sketches, and its reference images are sent with them. null clears the marks and keeps Sketch & point.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        id: z.string().describe("The Edit node's id."),
        marks: marksSchema
          .nullable()
          .describe(
            'The marks, such as [{"kind":"box","from":{"x":0.1,"y":0.2},"to":{"x":0.4,"y":0.6},"material":"brushed steel"}, {"kind":"point","at":{"x":0.7,"y":0.3},"note":"make the mug dark red"}]. Marks go on the image being edited: leave "image" out (or 1).',
          ),
        keepRest: z
          .boolean()
          .optional()
          .describe(
            "true puts the original back outside the area the marks cover. false (the default for a new Sketch & point) keeps the model's whole result, so the change can blend in.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "set_node_marks", async ({ canvas: ref, id, marks, keepRest }) => {
      const canvas = resolveCanvas(ctx, ref);
      await marksTarget(ctx, canvas.id, id);
      const params: Record<string, unknown> = {
        mode: "sketch",
        marks,
        ...(keepRest !== undefined && { sketchKeepOriginal: keepRest }),
      };
      return applyEdits(ctx, canvas.id, [{ op: "update_node", id, params }], { label: () => `Node ${id}` });
    }),
  );

  server.registerTool(
    "delete_nodes",
    {
      title: "Remove nodes",
      description:
        "Removes nodes and their connections. A frame's nodes move out of it. The canvas keeps a version from before the agent's first change.",
      inputSchema: { canvas: z.string().describe(canvasField), ids: z.array(z.string()).min(1).max(500) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guarded(ctx, "delete_nodes", ({ canvas, ids }) =>
      applyEdits(ctx, canvas, [{ op: "remove_nodes", ids }], { label: () => "Removing" }),
    ),
  );

  server.registerTool(
    "move_node",
    {
      title: "Move a node",
      description:
        "Moves a node to a position (canvas coordinates of its top-left corner), or into or out of a frame. A position on top of another node moves to the nearest free spot unless exact is true.",
      inputSchema: {
        canvas: z.string().describe(canvasField),
        ...canvasEditSchema.options[2].omit({ op: true }).shape,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guarded(ctx, "move_node", ({ canvas, ...edit }) =>
      applyEdits(ctx, canvas, [{ op: "move_node", ...edit }], { label: () => `Node ${edit.id}` }),
    ),
  );
}
