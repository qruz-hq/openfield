import {
  type Capabilities,
  KEEP_REST_SENSITIVITY,
  MARKS_MAX,
  MASK_COMPOSITE_DEFAULTS,
  MASK_COMPOSITE_MAX_PX,
  type Mark,
  type ModelKey,
} from "@openfield/core";
import type { ComposerValues } from "@openfield/providers/manifest";
import { create } from "zustand";
import { type ReferenceSlice, referenceSlice } from "../../image/composer/store";
import { anyKeepRestDraft, useKeepRestDrafts } from "./keep-rest-draft";
import { MAX_BRUSH_SIZE, MaskEditor, MIN_BRUSH_SIZE, type Rect } from "./mask";
import { DEFAULT_MARK_COLOR, DEFAULT_SKETCH_TOOL, type SketchTool } from "./sketch";

// One edit in the detail view's Edit tab (§4.6): the image it's on, the mask painted over it, the
// tool in hand and what the panel asks for. Its own store, so editing never touches the composer's
// prompt, model or references. Nothing persists: an edit lasts while its image is open.
//
// The mask itself is a MaskEditor, one coverage byte per image pixel plus its own undo history. It's
// mutable, so the store holds it by reference and bumps `maskVersion` whenever it changes; what
// changed goes to the paint surface (subscribeMask), which redraws just that part of the overlay.

export type MaskTool = "pan" | "brush" | "eraser" | "lasso" | "rect";

/**
 * Paint area: a mask says what may change. Sketch & point (models with capabilities.marks): marks
 * on the image say where, and the prompt says what (design VxRpG1BiE8).
 */
export type EditMode = "paint" | "sketch";

/** A tool from either mode's toolbar: the keys pick from both (keys.ts). */
export type EditTool = MaskTool | SketchTool;

const MASK_TOOLS: readonly string[] = ["pan", "brush", "eraser", "lasso", "rect"] satisfies MaskTool[];
const SKETCH_TOOLS: readonly string[] = [
  "pan",
  "brush",
  "circle",
  "box",
  "arrow",
  "point",
] satisfies SketchTool[];

/** What a fresh edit starts on, and what Esc goes back to. */
export const DEFAULT_TOOL: MaskTool = "brush";

/** The brush starts at this share of the image's short side: 92 px on a 1152 × 1536 photo. */
const BRUSH_SHARE = 0.08;

export const defaultBrushSize = (width: number, height: number) =>
  Math.round(Math.min(MAX_BRUSH_SIZE, Math.max(MIN_BRUSH_SIZE, Math.min(width, height) * BRUSH_SHARE)));

// The brush size slider runs on a square-root scale, so the small sizes that need precision get
// most of its length: 92 px sits at 42% of it, as the design draws it.
export const BRUSH_SLIDER_STEPS = 1000;

export const sliderOfSize = (size: number) =>
  Math.round(Math.sqrt((size - MIN_BRUSH_SIZE) / (MAX_BRUSH_SIZE - MIN_BRUSH_SIZE)) * BRUSH_SLIDER_STEPS);

export const sizeOfSlider = (value: number) =>
  Math.round(MIN_BRUSH_SIZE + (MAX_BRUSH_SIZE - MIN_BRUSH_SIZE) * (value / BRUSH_SLIDER_STEPS) ** 2);

/** The brush size the slider moved to. Near 1 px several steps round to one size; a key still moves it a pixel. */
export function brushSizeAt(value: number, size: number): number {
  const next = sizeOfSlider(value);
  return next !== size ? next : size + Math.sign(value - sliderOfSize(size));
}

export interface MaskState {
  empty: boolean;
  /** Painted enough somewhere for the server to change it: what Generate waits for. */
  changes: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const NO_MASK: MaskState = { empty: true, changes: false, canUndo: false, canRedo: false };

/** What the last run that saved new images was made from. */
export interface KeptEdit {
  maskVersion: number;
  marksVersion: number;
  prompt: string;
  references: readonly string[];
}

export interface EditSessionState extends ReferenceSlice {
  /** The image being edited, or null when no edit is open. */
  assetId: string | null;
  /** The mask at the image's stored size, with its undo history. */
  editor: MaskEditor | null;
  /** Goes up whenever the mask's pixels change. */
  maskVersion: number;
  mask: MaskState;
  tool: MaskTool;
  /** Brush and eraser diameter, in image pixels. */
  brushSize: number;
  /** 0-100. */
  hardness: number;
  /** How strongly the painted area shows over the image, 0-100. */
  maskOpacity: number;
  prompt: string;
  /** null until the person picks one. Like the size settings, it carries on to the next edit. */
  model: ModelKey | null;
  /** Resolution and quality. The aspect always follows the image. */
  values: ComposerValues;
  batch: number;
  /** Keep the rest of the image: put the original back outside the mask. */
  composite: boolean;
  /**
   * Keep the rest was switched by hand in this edit. Until then a model that takes the mask
   * itself has its own say (maskEdit.keepRest): paintKeepsRest.
   */
  compositeAsked: boolean;
  featherPx: number;
  expandPx: number;
  /** How readily the model's small changes count as real when the rest is kept, 0 to 100. */
  sensitivity: number;
  /** The server turned the image away: a phone photo stored on its side (design 6YuF99zpGo). */
  turned: boolean;
  /**
   * The mask as it was last saved for a run. While `maskVersion` still matches, Generate again
   * sends it by id instead of saving it once more.
   */
  savedMask: { version: number; assetId: string } | null;
  /**
   * The mask, words and references the last run saved new images from. While the edit still
   * matches them, they're in the library, so leaving loses nothing.
   */
  kept: KeptEdit | null;
  /**
   * Set while "Leave this edit?" is asked: what leaving does once the person agrees. Every way out
   * of an edit with a mask or a prompt goes through leaveEdit, which sets it.
   */
  leaving: (() => void) | null;
  mode: EditMode;
  sketchTool: SketchTool;
  /** The colour the next mark is drawn in: the toolbar's swatch. */
  markColor: string;
  /** Sketch & point's marks, numbered from 1 in this order. */
  marks: readonly Mark[];
  /** The mark picked on the image or in the list: its popover is open and its row lit. */
  selectedMark: number | null;
  /** The marks as they were before each change, and after each undo, for Undo and Redo. */
  marksPast: readonly (readonly Mark[])[];
  marksFuture: readonly (readonly Mark[])[];
  /** Goes up whenever the marks change, as `maskVersion` does for the mask. */
  marksVersion: number;
  /**
   * Keep the rest in Sketch & point: off by default, so the change can blend in. On, the marks'
   * area becomes the mask the original is put back outside of.
   */
  sketchComposite: boolean;

  /** Starts an edit on an image at its stored size, or keeps the one already open on it. */
  start: (assetId: string, width: number, height: number, initial?: Uint8Array) => void;
  /** Drops the edit and its mask. */
  end: () => void;
  /** Puts a tool in hand, in the mode it belongs to. A paint tool does nothing while sketching. */
  setTool: (tool: EditTool) => void;
  /** Esc: the mode's first tool back in hand. False when it already was. */
  resetTool: () => boolean;
  setMode: (mode: EditMode) => void;
  setMarkColor: (color: string) => void;
  /** Adds a mark and picks it. Past MARKS_MAX it does nothing. */
  addMark: (mark: Mark) => void;
  /**
   * Changes a mark. `record` false leaves Undo where it was, for a material typed letter by letter:
   * recordMarks then makes the whole word one step.
   */
  updateMark: (index: number, patch: Partial<Mark>, record?: boolean) => void;
  /** Records `before` as the marks Undo goes back to, when they differ from the marks now. */
  recordMarks: (before: readonly Mark[]) => void;
  removeMark: (index: number) => void;
  clearMarks: () => void;
  selectMark: (index: number | null) => void;
  setSketchComposite: (composite: boolean) => void;
  setBrushSize: (size: number) => void;
  setHardness: (hardness: number) => void;
  setMaskOpacity: (opacity: number) => void;
  setPrompt: (prompt: string) => void;
  setModel: (model: ModelKey) => void;
  setValues: (values: ComposerValues) => void;
  setBatch: (batch: number) => void;
  setComposite: (composite: boolean) => void;
  setFeatherPx: (px: number) => void;
  setExpandPx: (px: number) => void;
  setSensitivity: (sensitivity: number) => void;
  setTurned: (turned: boolean) => void;
  /** Remembers the mask saved for the current `maskVersion`. */
  setSavedMask: (assetId: string, version: number) => void;
  setKept: (kept: KeptEdit) => void;
  /** Runs one change on the mask: a stroke's step, a shape, undo. `change` returns what it redrew. */
  changeMask: (change: (editor: MaskEditor) => Rect | null) => Rect | null;
  undo: () => void;
  redo: () => void;
  invert: () => void;
  clear: () => void;
}

/**
 * Whether Paint area keeps the rest of the image: as switched in this edit, else as the model says
 * (Nano Banana 3 already leaves the rest nearly untouched, so it starts off), else on.
 */
export const paintKeepsRest = (
  state: Pick<EditSessionState, "composite" | "compositeAsked">,
  caps: Pick<Capabilities, "maskEdit"> | undefined,
): boolean => (state.compositeAsked ? state.composite : (caps?.maskEdit?.keepRest ?? state.composite));

type MaskListener = (rect: Rect | null) => void;
const maskListeners = new Set<MaskListener>();

/**
 * Called with the part of the mask that changed, or null when all of it may have (a new edit).
 * Returns the unsubscribe.
 */
export function subscribeMask(listener: MaskListener): () => void {
  maskListeners.add(listener);
  return () => maskListeners.delete(listener);
}

const maskStateOf = (editor: MaskEditor | null): MaskState =>
  editor
    ? {
        empty: editor.isEmpty(),
        changes: editor.hasChange(),
        canUndo: editor.canUndo,
        canRedo: editor.canRedo,
      }
    : NO_MASK;

const sameMask = (a: MaskState, b: MaskState) =>
  a.empty === b.empty && a.changes === b.changes && a.canUndo === b.canUndo && a.canRedo === b.canRedo;

const FRESH = {
  assetId: null,
  editor: null,
  maskVersion: 0,
  mask: NO_MASK,
  tool: DEFAULT_TOOL,
  // start() sizes it to the image.
  brushSize: 92,
  prompt: "",
  composite: MASK_COMPOSITE_DEFAULTS.composite,
  compositeAsked: false,
  featherPx: MASK_COMPOSITE_DEFAULTS.featherPx,
  expandPx: MASK_COMPOSITE_DEFAULTS.expandPx,
  sensitivity: KEEP_REST_SENSITIVITY.default,
  turned: false,
  savedMask: null,
  kept: null,
  leaving: null,
  sketchTool: DEFAULT_SKETCH_TOOL,
  marks: [],
  selectedMark: null,
  marksPast: [],
  marksFuture: [],
  marksVersion: 0,
  sketchComposite: false,
} satisfies Partial<EditSessionState>;

const clampPx = (px: number) => Math.round(Math.min(MASK_COMPOSITE_MAX_PX, Math.max(0, px)));

export const useEditSession = create<EditSessionState>()((set, get) => {
  const changeMask = (change: (editor: MaskEditor) => Rect | null): Rect | null => {
    const { editor, maskVersion, mask } = get();
    if (!editor) return null;
    const rect = change(editor);
    // Mid-stroke the flags wait for the stroke's end: erasing would otherwise rescan the whole
    // mask for emptiness on every pointer move.
    const next = editor.stroking ? mask : maskStateOf(editor);
    // Only a change to the pixels is a new mask: an undo with nothing to undo keeps the saved one.
    set({
      ...(rect && { maskVersion: maskVersion + 1 }),
      ...(sameMask(mask, next) ? {} : { mask: next }),
    });
    if (rect) for (const listener of maskListeners) listener(rect);
    return rect;
  };

  /** Replaces the marks, recording the ones before for Undo. */
  const commitMarks = (marks: readonly Mark[], selectedMark: number | null) =>
    set((state) => ({
      marks,
      selectedMark,
      marksPast: [...state.marksPast, state.marks],
      marksFuture: [],
      marksVersion: state.marksVersion + 1,
    }));

  const stepMarks = (back: boolean) =>
    set((state) => {
      const from = back ? state.marksPast : state.marksFuture;
      const marks = from.at(-1);
      if (!marks) return {};
      const rest = from.slice(0, -1);
      const other = back ? state.marksFuture : state.marksPast;
      return {
        marks,
        selectedMark: null,
        ...(back
          ? { marksPast: rest, marksFuture: [...other, state.marks] }
          : { marksFuture: rest, marksPast: [...other, state.marks] }),
        marksVersion: state.marksVersion + 1,
      };
    });

  return {
    ...FRESH,
    mode: "paint",
    markColor: DEFAULT_MARK_COLOR,
    // Hardness, the overlay's strength, the model and its sizes are the person's taste, so they
    // outlast an edit. Keep the rest starts again with each one, on unless the model says otherwise.
    hardness: 80,
    maskOpacity: 50,
    model: null,
    values: {},
    batch: 1,
    ...referenceSlice(set),
    start: (assetId, width, height, initial) => {
      const { editor } = get();
      if (get().assetId === assetId && editor?.mask.width === width && editor.mask.height === height) return;
      const next = new MaskEditor(width, height, initial ? { initial } : {});
      useKeepRestDrafts.getState().clear();
      set({
        ...FRESH,
        references: [],
        assetId,
        editor: next,
        mask: maskStateOf(next),
        brushSize: defaultBrushSize(width, height),
      });
      for (const listener of maskListeners) listener(null);
    },
    end: () => {
      useKeepRestDrafts.getState().clear();
      set({ ...FRESH, references: [] });
    },
    setTool: (tool) => {
      if (get().mode === "sketch") {
        if (SKETCH_TOOLS.includes(tool)) set({ sketchTool: tool as SketchTool });
      } else if (MASK_TOOLS.includes(tool)) set({ tool: tool as MaskTool });
    },
    resetTool: () => {
      const { mode, tool, sketchTool } = get();
      if (mode === "sketch" ? sketchTool === DEFAULT_SKETCH_TOOL : tool === DEFAULT_TOOL) return false;
      set(mode === "sketch" ? { sketchTool: DEFAULT_SKETCH_TOOL } : { tool: DEFAULT_TOOL });
      return true;
    },
    setMode: (mode) => set({ mode, selectedMark: null }),
    setMarkColor: (markColor) => set({ markColor }),
    addMark: (mark) => {
      const { marks } = get();
      if (marks.length >= MARKS_MAX) return;
      commitMarks([...marks, mark], marks.length);
    },
    updateMark: (index, patch, record = true) => {
      const { marks, selectedMark } = get();
      const mark = marks[index];
      if (!mark) return;
      const next = marks.map((m, i) => (i === index ? ({ ...m, ...patch } as Mark) : m));
      if (record) commitMarks(next, selectedMark);
      else set((state) => ({ marks: next, marksVersion: state.marksVersion + 1 }));
    },
    removeMark: (index) => {
      const { marks } = get();
      if (!marks[index]) return;
      commitMarks(
        marks.filter((_, i) => i !== index),
        null,
      );
    },
    clearMarks: () => {
      if (get().marks.length > 0) commitMarks([], null);
    },
    recordMarks: (before) =>
      set((state) =>
        before === state.marks ? {} : { marksPast: [...state.marksPast, before], marksFuture: [] },
      ),
    selectMark: (selectedMark) => set({ selectedMark }),
    setSketchComposite: (sketchComposite) => set({ sketchComposite }),
    setBrushSize: (brushSize) =>
      set({ brushSize: Math.round(Math.min(MAX_BRUSH_SIZE, Math.max(MIN_BRUSH_SIZE, brushSize))) }),
    setHardness: (hardness) => set({ hardness: Math.round(Math.min(100, Math.max(0, hardness))) }),
    setMaskOpacity: (maskOpacity) =>
      set({ maskOpacity: Math.round(Math.min(100, Math.max(0, maskOpacity))) }),
    setPrompt: (prompt) => set({ prompt }),
    setModel: (model) => set({ model }),
    setValues: (values) => set((state) => ({ values: { ...state.values, ...values } })),
    setBatch: (batch) => set({ batch: Math.max(1, Math.round(batch)) }),
    setComposite: (composite) => set({ composite, compositeAsked: true }),
    setFeatherPx: (px) => set({ featherPx: clampPx(px) }),
    setExpandPx: (px) => set({ expandPx: clampPx(px) }),
    setSensitivity: (sensitivity) =>
      set({
        sensitivity: Math.round(
          Math.min(KEEP_REST_SENSITIVITY.max, Math.max(KEEP_REST_SENSITIVITY.min, sensitivity)),
        ),
      }),
    setTurned: (turned) => set({ turned }),
    setSavedMask: (assetId, version) => set({ savedMask: { assetId, version } }),
    setKept: (kept) => set({ kept }),
    changeMask,
    undo: () => (get().mode === "sketch" ? stepMarks(true) : void changeMask((editor) => editor.undo())),
    redo: () => (get().mode === "sketch" ? stepMarks(false) : void changeMask((editor) => editor.redo())),
    invert: () => void changeMask((editor) => editor.apply({ type: "invert" })),
    clear: () => void changeMask((editor) => editor.apply({ type: "clear" })),
  };
});

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Something would be lost by leaving: a painted mask, marks, a prompt or a reference that no run has saved
 * new images from yet.
 */
export function editHasWork(state: EditSessionState = useEditSession.getState()): boolean {
  if (state.assetId === null) return false;
  // Keep the rest moved on a new image and not applied: leaving would lose it.
  if (anyKeepRestDraft()) return true;
  if (
    state.mask.empty &&
    state.marks.length === 0 &&
    state.prompt.trim() === "" &&
    state.references.length === 0
  )
    return false;
  const { kept } = state;
  return !(
    kept &&
    kept.maskVersion === state.maskVersion &&
    kept.marksVersion === state.marksVersion &&
    kept.prompt === state.prompt &&
    sameIds(kept.references, state.references)
  );
}

/**
 * Leaves the edit: at once when nothing would be lost, else after "Leave this edit?" agrees. The
 * dialog lives in the detail view and reads `leaving`.
 */
export function leaveEdit(then: () => void): void {
  if (editHasWork()) useEditSession.setState({ leaving: then });
  else then();
}

/** "Leave": drops the edit, then does what was asked. */
export function confirmLeave(): void {
  const then = useEditSession.getState().leaving;
  useEditSession.getState().end();
  then?.();
}

/**
 * Adds references to the edit that `editor` belongs to, while it's still the one open. An upload
 * that finishes after the person left it (Esc, another image) lands on no edit.
 */
export function addReferencesTo(editor: MaskEditor | null, assetIds: readonly string[]): void {
  const session = useEditSession.getState();
  if (editor !== null && session.editor === editor) session.addReferences(assetIds);
}

/** "Keep editing". */
export const cancelLeave = () => useEditSession.setState({ leaving: null });
