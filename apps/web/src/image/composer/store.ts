import type { ModelKey } from "@openfield/core";
import type { ComposerValues } from "@openfield/providers/manifest";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { safeStorage } from "../../lib/storage";
import type { RequestChoices } from "./advanced";

// What the person has set up in the composer. Submitting never clears it, and it survives a
// reload (§3.1). Unset values mean "the model's own default".

/**
 * Reference images in the order the model gets them, and the ways to change them. The composer's
 * store has one; another surface (the Edit view) spreads `referenceSlice` into its own, so its
 * reference row never touches the composer's.
 */
export interface ReferenceSlice {
  references: string[];
  addReference: (assetId: string) => void;
  /** Adds several at the end, in order, skipping ones already there. */
  addReferences: (assetIds: readonly string[]) => void;
  /** Replaces them all, in this order (the library picker's Add). */
  setReferences: (assetIds: readonly string[]) => void;
  removeReference: (assetId: string) => void;
  /** Moves one to position `to`. The first is the primary reference. */
  moveReference: (assetId: string, to: number) => void;
}

/** Zustand's `set`, as far as the reference actions need it. */
type SetReferences = (update: (state: ReferenceSlice) => ReferenceSlice | Partial<ReferenceSlice>) => void;

/** An empty reference list and its actions, for any zustand store to spread in. */
export const referenceSlice = (set: SetReferences): ReferenceSlice => ({
  references: [],
  // The same state back when it's already there, so nothing re-renders.
  addReference: (assetId) =>
    set((state) =>
      state.references.includes(assetId) ? state : { references: [...state.references, assetId] },
    ),
  addReferences: (assetIds) =>
    set((state) => ({
      references: [...state.references, ...new Set(assetIds)].filter((id, at, all) => all.indexOf(id) === at),
    })),
  setReferences: (assetIds) => set(() => ({ references: [...new Set(assetIds)] })),
  removeReference: (assetId) =>
    set((state) => ({ references: state.references.filter((id) => id !== assetId) })),
  moveReference: (assetId, to) =>
    set((state) => {
      if (!state.references.includes(assetId)) return state;
      const rest = state.references.filter((id) => id !== assetId);
      rest.splice(Math.max(0, Math.min(rest.length, to)), 0, assetId);
      return { references: rest };
    }),
});

export interface ComposerState extends ComposerValues, ReferenceSlice {
  prompt: string;
  /** null until the person picks one; the default model applies meanwhile. */
  model: ModelKey | null;
  batch: number;
  /**
   * Assets riding along as references on the next run (a feed tile's Use as reference). Not
   * persisted: an asset queued from one session may not still make sense to send after a reload.
   */
  references: string[];
  /**
   * Each model's own settings beyond the chips, such as a related set, by model so switching away
   * and back keeps them.
   */
  providerOptions: Partial<Record<ModelKey, Record<string, unknown>>>;
  /** Advanced's background and file format, by model like providerOptions. */
  requestChoices: Partial<Record<ModelKey, RequestChoices>>;
  setPrompt: (prompt: string) => void;
  setBatch: (batch: number) => void;
  setValues: (values: ComposerValues) => void;
  /** Switch model with the values already carried or clamped for it. */
  switchModel: (model: ModelKey | null, values: ComposerValues, batch: number) => void;
  setProviderOption: (model: ModelKey, field: string, value: unknown) => void;
  setRequestChoices: (model: ModelKey, choices: RequestChoices) => void;
  /** Advanced's Reset all: the model's own fields back to their defaults, except those in `keep`. */
  resetAdvanced: (model: ModelKey, keep: readonly string[]) => void;
}

export const useComposer = create<ComposerState>()(
  persist(
    (set) => ({
      prompt: "",
      model: null,
      batch: 1,
      providerOptions: {},
      requestChoices: {},
      ...referenceSlice(set),
      setPrompt: (prompt) => set({ prompt }),
      setBatch: (batch) => set({ batch }),
      setValues: (values) => set(values),
      switchModel: (model, values, batch) =>
        set({ model, aspect: values.aspect, resolution: values.resolution, quality: values.quality, batch }),
      setProviderOption: (model, field, value) =>
        set((state) => ({
          providerOptions: {
            ...state.providerOptions,
            [model]: { ...state.providerOptions[model], [field]: value },
          },
        })),
      setRequestChoices: (model, choices) =>
        set((state) => ({ requestChoices: { ...state.requestChoices, [model]: choices } })),
      resetAdvanced: (model, keep) =>
        set((state) => {
          const own = state.providerOptions[model] ?? {};
          const kept = Object.fromEntries(Object.entries(own).filter(([field]) => keep.includes(field)));
          return {
            providerOptions: { ...state.providerOptions, [model]: kept },
            requestChoices: { ...state.requestChoices, [model]: {} },
          };
        }),
    }),
    {
      name: "openfield.composer",
      // A new field merges into what's saved, so this stays version 1 and nothing saved is lost.
      version: 1,
      // Half a second after the last change, not on every keystroke.
      storage: safeStorage({ debounceMs: 500 }),
      partialize: ({
        prompt,
        model,
        batch,
        aspect,
        resolution,
        quality,
        providerOptions,
        requestChoices,
      }) => ({
        prompt,
        model,
        batch,
        aspect,
        resolution,
        quality,
        providerOptions,
        requestChoices,
      }),
    },
  ),
);
