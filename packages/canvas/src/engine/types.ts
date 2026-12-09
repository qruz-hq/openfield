import type {
  AdapterOp,
  AspectRatio,
  Background,
  CANVAS_PORT_TYPES,
  CanvasBlockReason,
  CanvasNodeState,
  CanvasNodeType,
  CanvasRunNodeResult,
  CanvasRunNodeState,
  CanvasRunState,
  CompositeSettings,
  CostEstimate,
  ErrorCode,
  LayerRequest,
  Mark,
  MaskEditProblem,
  MessageKey,
  ModelKey,
  ModelListItem,
  OutputFormat,
  PixelSize,
  ReferenceRole,
  ResolutionTier,
  SizeSpec,
  VideoRequest,
} from "@openfield/core";
import type { CanvasNodeResult } from "@openfield/core/canvas";
import type { AskPrice, RunSpeed } from "@openfield/providers/manifest";

// Shared engine vocabulary (§7.6, §7.7, §0.11). Pure types plus a few constant tables: no React,
// no store, no fetch, so the compiler, fingerprints and their tests stay plain functions.

// Ports

export type PortType = (typeof CANVAS_PORT_TYPES)[number];
export type PortDirection = "in" | "out";
/** single: one edge, a second one replaces it. multi: N edges, kept in connection order. */
export type PortArity = "single" | "multi";
/** How many values an output hands on. A list into a single input fans out (§7.7). */
export type PortItems = "one" | "list";

/** Where an input's images go in each request the node makes. Text is resolved into the prompt. */
export type PortBinding =
  | { to: "prompt" }
  | { to: "references"; role: ReferenceRole }
  | { to: "base" }
  | { to: "mask" }
  /** A video's first and last frame (`video.startFrame`, `video.endFrame`). */
  | { to: "start_frame" }
  | { to: "end_frame" };

export interface PortSpec {
  /** The React Flow handle id, stored on edges as sourceHandle / targetHandle. Never rename. */
  id: string;
  /** The port's name in its tooltip ("Reference images"). */
  label?: MessageKey;
  direction: PortDirection;
  type: PortType;
  /** Inputs only. Outputs always accept any number of edges. */
  arity: PortArity;
  /** Outputs only. */
  items: PortItems;
  /** Must be connected (or filled inline) before the node can run. */
  required: boolean;
  /** Inputs only: how the run plan uses the values. */
  binding?: PortBinding;
  /**
   * Hidden until the feature behind it ships (the style input waits for the Style node, M4-20).
   * A hidden port isn't drawn, takes no connections and doesn't count for the rail layout, unless
   * it keeps its slot.
   */
  hidden?: boolean;
  /**
   * With `hidden`: its place on the rail stays empty, so the ports around it sit where the design
   * puts them and don't move when it ships (Generate's style input, design Y5jjx).
   */
  keepSlot?: boolean;
  /** Drawn with the Images icon rather than its type's own: Edit's references (design BDnK6). */
  glyph?: "images";
  /** A name of the node's own for the port, over `label`: a Layers node's layer ("Red berries"). */
  name?: string;
  /** The port's centre from the node's top, for a rail that isn't spread round the middle. */
  top?: number;
  /**
   * Drawn, and still linked, though it hands on nothing now: a Layers output whose layer the last
   * run didn't make. It takes no new links.
   */
  gone?: boolean;
  /**
   * Inputs only: drawn dimmed and still linked, though the node doesn't read it in its current
   * settings. Says why in the port's tooltip, and what
   * comes in on it doesn't count towards the node being up to date.
   */
  unused?: MessageKey;
}

/** Compatibility (§7.6). "coerce" is image into mask: luminance becomes alpha, white is the edit area. */
export type PortFlow = "ok" | "coerce" | "no";

export const PORT_COMPATIBILITY: Readonly<Record<PortType, Readonly<Record<PortType, PortFlow>>>> = {
  text: { text: "ok", image: "no", mask: "no", preset: "no", video: "no", audio: "no" },
  image: { text: "no", image: "ok", mask: "coerce", preset: "no", video: "no", audio: "no" },
  mask: { text: "no", image: "ok", mask: "ok", preset: "no", video: "no", audio: "no" },
  preset: { text: "no", image: "no", mask: "no", preset: "ok", video: "no", audio: "no" },
  video: { text: "no", image: "no", mask: "no", preset: "no", video: "ok", audio: "no" },
  audio: { text: "no", image: "no", mask: "no", preset: "no", video: "no", audio: "ok" },
};

export const portFlow = (from: PortType, to: PortType): PortFlow => PORT_COMPATIBILITY[from][to];

/** Every node also has these four pairs, for annotation arrows only. They never carry data. */
export const ANNOTATION_SIDES = ["top", "right", "bottom", "left"] as const;
export type AnnotationSide = (typeof ANNOTATION_SIDES)[number];
export const annotationSourceHandle = (side: AnnotationSide) => `arrow-source-${side}` as const;
export const annotationTargetHandle = (side: AnnotationSide) => `arrow-target-${side}` as const;
export const isAnnotationHandle = (handleId: string | null | undefined): boolean =>
  !!handleId && /^arrow-(source|target)-(top|right|bottom|left)$/.test(handleId);

/** Port rails: centres 36 apart, spread around the node's vertical middle (Canvas kit pUPWt). */
export const PORT_SPACING = 36;

// Context every pure engine function receives

export interface EngineContext {
  /**
   * Enabled models with their manifests, from GET /api/models: images only, or every modality
   * (?modality=all). Each node keeps to the models that make what it makes.
   */
  models: readonly ModelListItem[];
  model(key: string | null | undefined): ModelListItem | undefined;
  /** settings.defaultModel, else the first image model with a key. Image nodes start on it. */
  defaultModel: ModelKey | null;
  /** The first video model with a key, else the first video model. The Video node starts on it. */
  defaultVideoModel?: ModelKey | null;
  /** The model the Edit node starts on: one that takes a mask where it can (defaultEditModel). */
  defaultEditModel?: ModelKey | null;
  /**
   * The model an Edit node with none chosen runs on this image: defaultEditModel, unless its own
   * rules turn the image away (Nano Banana 3 on a photo over about 4 MP) and another mask model
   * takes it. Absent: defaultEditModel whatever the image.
   */
  defaultEditModelFor?(image: PixelSize): ModelKey | null;
  /**
   * settings.regionalFallback: a mask can go to a model that only redraws the whole image, with the
   * rest put back afterwards. On when absent.
   */
  regionalFallback?: boolean;
  /** settings.defaultBatch: how many images a new Generate node makes. */
  defaultBatch?: number;
  /** settings.defaultAspect: written into a new node. A node without a size uses the model's default. */
  defaultAspect?: AspectRatio | null;
  /** True when the person turned this company off in Settings (its models are hidden then). */
  companyOff?(providerId: string): boolean;
  /** Images the canvas names that aren't in this library: drawn as placeholders, never sent. */
  missing?: ReadonlySet<string>;
  /**
   * An image's stored size, where it's known. An edit is priced at the size the server asks for,
   * which follows its base's shape.
   */
  imageSize?(assetId: string): { width: number; height: number } | undefined;
  /**
   * The speed a run of this model gets from its company's settings (§0.3), for an op (generate
   * when left out): some speeds are offered for generating only. Standard when absent.
   */
  runSpeed?(model: ModelListItem, op?: AdapterOp): RunSpeed;
  /**
   * Prices a model its company prices per request (Higgsfield, §6.9). The web app asks through the
   * server; without it those models are priced from their manifest.
   */
  askPrice?: AskPrice;
}

/** A node as the engine sees it: document fields only, params already parsed by its type. */
export interface EngineNode<P = Record<string, unknown>> {
  id: string;
  type: CanvasNodeType;
  typeVersion: number;
  title: string | null;
  params: P;
  result: CanvasNodeResult | null;
}

// Values on edges at plan time

export type PortValue =
  | { kind: "text"; text: string }
  /** `prompt`: the text that made it, when a node here made it (Variations reuses it). */
  | { kind: "asset"; assetId: string; model?: ModelKey | null; prompt?: string }
  /**
   * A runnable node in the same run. Its images arrive later; `expected` is for fan-out and cost.
   * `current`: the images that node has now (its card shows them), which it hands on if it doesn't
   * run again. Set by evaluateGraph.
   */
  | {
      kind: "pending";
      nodeId: string;
      port: string;
      expected: number;
      prompt?: string;
      current?: readonly string[];
    };

/** By input port id, values in edge order. */
export type ResolvedInputs = Readonly<Record<string, readonly PortValue[]>>;
/** By output port id. */
export type OutputValues = Readonly<Record<string, readonly PortValue[]>>;

/** Prompt parts (upstream text, then the node's own) join with a new line. */
export const PROMPT_JOINER = "\n";

// Blockers (the hatched band, §7.5). Copy lives with the nodes, keyed by kind.

export type NodeBlocker =
  | { kind: "no_key"; model: ModelKey }
  | { kind: "model_unavailable"; model: ModelKey | null }
  | { kind: "company_off"; model: ModelKey }
  | { kind: "missing_input"; port: string }
  | { kind: "no_prompt" }
  | { kind: "references_unsupported"; model: ModelKey }
  | { kind: "too_many_references"; model: ModelKey; max: number }
  /** An end frame is connected, and this video model can't end on one. */
  | { kind: "end_frame_unsupported"; model: ModelKey }
  /** A mask on a model that only redraws the whole image, with approximate area edits off in Settings. */
  | { kind: "area_edit_off"; model: ModelKey; name: string }
  /** An edit with no mask: none painted in the node and none connected. */
  | { kind: "no_mask" }
  /** Sketch & point on a model that doesn't read marks. */
  | { kind: "marks_unsupported"; model: ModelKey }
  /**
   * The model takes the mask itself, and its own rules turn this image away (Nano Banana 3's Paint
   * area: too large, too small, too long and thin, or see-through). `message` says why, in its words.
   */
  | { kind: "mask_edit"; model: ModelKey; problem: MaskEditProblem; message: string }
  /** The image coming into an Upscale node is one the model can't take, or already that large. */
  | { kind: "upscale_input"; model: ModelKey; problem: "size" | "large"; message: string }
  /** The image coming into a Layers node can't be split: too small, or several at once. */
  | { kind: "layer_input"; problem: "small" | "several"; width?: number; height?: number }
  /**
   * The mask painted in the node was painted on another image than the one coming in now. `several`:
   * more than one comes in, and a painted mask fits one.
   */
  | { kind: "mask_stale"; several?: boolean }
  /** An edit with nothing said about the change, upstream or in the node. */
  | { kind: "no_description" }
  /** Variations in Prompts or Models mode needs at least `min` entries. */
  | { kind: "needs_more"; what: "prompts" | "models"; min: number }
  /** A fan-out that would make more images than a run can (CANVAS_RUN_MAX_JOBS). */
  | { kind: "too_many_jobs"; max: number }
  /** An image it reads isn't in this library. */
  | { kind: "missing_asset" }
  | { kind: "upstream_failed"; nodeId: string }
  | { kind: "upstream_blocked"; nodeId: string }
  /** In a loop, or below one. Only an imported file can make one; connecting never does. */
  | { kind: "loop" };

// Fingerprints (§0.11, M4-16)

/**
 * What one node's fingerprint hashes, with hashCanonical() from @openfield/core:
 * typeId, typeVersion, normalized params, model key, manifest version and the upstream
 * fingerprints in port order. Annotation nodes have none.
 */
export interface FingerprintInput {
  typeId: CanvasNodeType;
  typeVersion: number;
  params: unknown;
  modelKey: ModelKey | null;
  manifestVersion: string | null;
  /** [inputPortId, upstream fingerprints in edge order], in the type's port order. */
  upstream: readonly (readonly [string, readonly string[]])[];
}

export interface FingerprintParams {
  /** Only what changes the images: resolved against the model's defaults, no UI-only fields. */
  params: unknown;
  model: ModelKey | null;
  manifestVersion: string | null;
  /** False when every run should give a new result anyway: seed "random" on a model with seeds. */
  cacheable: boolean;
}

// Compiling one node for the run plan (§7.7)

/** One request template: a GenerateRequest minus what the server fills in per job set. */
export interface RunCall {
  model: ModelKey;
  op: "generate" | "variation" | "edit" | "inpaint" | "decompose" | "upscale";
  prompt: string;
  negativePrompt?: string;
  enhancePrompt?: boolean;
  size: SizeSpec;
  resolution?: ResolutionTier;
  quality?: string;
  /** A video's settings; its frames come from the item's inputs. */
  video?: Omit<VideoRequest, "startFrame" | "endFrame">;
  batch: number;
  /** null: the server picks seeds, only on models that take them (§0.11). */
  seed: number | null;
  providerOptions?: Record<string, unknown>;
  /** A transparent or opaque background, on models that offer the choice (Nano Banana 3). */
  background?: Background;
  /** The file format asked for: PNG keeps a transparent background. */
  output?: { format: OutputFormat };
  /**
   * With a mask among the inputs: whether the original is put back outside it, and how far the mask
   * grows and softens first (core MaskInput). The mask itself is an input.
   */
  mask?: CompositeSettings;
  /** Caption for this call's images in the result grid, e.g. the prompt line. */
  label?: string;
  /** A layer split's size (op "decompose"). */
  layers?: LayerRequest;
  /** Sketch & point: places on the image, each with what to do there. */
  marks?: Mark[];
}

/** One image input of a plan item, bound into every request the node makes. */
export interface RunInput {
  port: string;
  to: "references" | "base" | "mask" | "start_frame" | "end_frame";
  role?: ReferenceRole;
  arity: PortArity;
  values: ({ kind: "asset"; assetId: string } | { kind: "node"; nodeId: string; port: string })[];
}

/**
 * One entry of the plan the browser POSTs to /api/canvases/:id/run (§8.3). Arrays are mutable on
 * purpose: the typed client's body type is zod's input type, which a readonly array can't fill.
 */
export interface RunPlanItem {
  nodeId: string;
  type: CanvasNodeType;
  typeVersion: number;
  fingerprint: string;
  model: ModelKey;
  params: Record<string, unknown>;
  inputs: RunInput[];
  calls: RunCall[];
  /** The node's current result, so the server can skip it when nothing changed and its images still exist. */
  cached: { fingerprint: string; assetIds: string[] } | null;
  /** ⌥-click: run even when cached. */
  bypassCache?: boolean;
}

export interface CompiledNode {
  item: RunPlanItem;
  /** Jobs after fan-out, counted against the 32-job rail (CANVAS_CONFIRM_JOBS). */
  expectedJobs: number;
  /** Local estimate for the whole node after fan-out (§0.13). The run-all preview uses the server's. */
  estimate: CostEstimate;
  /** Fan-out factor k, shown as the ×k badge when above 1. */
  fanOut: number;
}

export type CompileResult = { ok: true; node: CompiledNode } | { ok: false; blocker: NodeBlocker };

/** The pure half of a node type. Data nodes implement it; annotation nodes don't. */
export interface NodeEngine<P = Record<string, unknown>> {
  fingerprintParams(node: EngineNode<P>, ctx: EngineContext): FingerprintParams;
  /** Values handed downstream: text for Prompt, assets for sources and finished runs, pending otherwise. */
  outputs(node: EngineNode<P>, inputs: ResolvedInputs, ctx: EngineContext, willRun: boolean): OutputValues;
  /**
   * Values the node holds in its own params, by input port: the Edit node's painted mask. Each
   * fills its port only while nothing is connected to it.
   */
  inlineInputs?(node: EngineNode<P>, ctx: EngineContext): Readonly<Record<string, readonly PortValue[]>>;
  /** Why the node can't run right now, or null. */
  blocker(node: EngineNode<P>, inputs: ResolvedInputs, ctx: EngineContext): NodeBlocker | null;
  /** Runnable types only. */
  compile?(
    node: EngineNode<P>,
    inputs: ResolvedInputs,
    ctx: EngineContext,
    fingerprint: string,
  ): CompileResult;
}

// Live run state (not saved, not undoable)

export interface NodeRuntime {
  runId: string | null;
  /** From canvas_run.updated: queued, running, done, cached, failed, canceled or blocked. */
  state: CanvasNodeState;
  jobSetIds: readonly string[];
  /** Jobs finished and expected, for the progress bar and "2 of 6 done". */
  done: number;
  total: number;
  /** 0 to 1 over the node's jobs when the model reports progress; null draws an indeterminate bar. */
  progress: number | null;
  /** Its place in the company's queue, 1 first ("2nd in line"), from job.queued. Null until then. */
  position: number | null;
  startedAt: string | null;
  /** Newest job.partial frame, until the final image lands. */
  partialThumbUrl: string | null;
  error: { code: ErrorCode; reason?: string } | null;
  blocker: NodeBlocker | null;
  /** Skipped by the last run because nothing changed: the "Up to date" chip. */
  skipped: boolean;
  /** The result arrived after the node changed: "Made with older settings". */
  late: boolean;
  /** The fingerprint its run was sent with. A stopped run shows until the node changes. */
  fingerprint: string | null;
}

export const idleRuntime = (): NodeRuntime => ({
  runId: null,
  state: "idle",
  jobSetIds: [],
  done: 0,
  total: 0,
  progress: null,
  position: null,
  startedAt: null,
  partialThumbUrl: null,
  error: null,
  blocker: null,
  skipped: false,
  late: false,
  fingerprint: null,
});

/** What a node draws: one state band plus an optional chip (§7.5 node states). */
export interface NodeDisplay {
  state: CanvasNodeState;
  chip: "up_to_date" | "inputs_changed" | "older_settings" | null;
  blocker: NodeBlocker | null;
  /** ×k when a list fans out into this node. */
  fanOut: number;
  /** Locked, on its own or by its frame: it keeps its images and never runs again. */
  locked: boolean;
}

// The server's side of a run (§8.3), under the names the engine uses.

/** Why the server held a node back. */
export type RunBlockReason = CanvasBlockReason;
/** One row of the run response's `nodes`: what a node will cost and whether it runs at all. */
export type RunNodeSummary = CanvasRunNodeResult;
/** One node of a canvas_run.updated frame. */
export type RunNodeState = CanvasRunNodeState;
/** The whole state of one run, as canvas_run.updated and GET …/runs send it. */
export type RunState = CanvasRunState;
