import {
  type AssetListItem,
  MASK_COMPOSITE_DEFAULTS,
  MASK_MAX_PIXELS,
  type ModelListItem,
  newId,
  type PixelSize,
  t,
} from "@openfield/core";
import {
  type EditBase,
  type EditPlan,
  editBody,
  editOpFor,
  editState,
  referenceInputsFor,
  resolveValues,
} from "@openfield/providers/manifest";
import { Button, cn, Divider, Spinner, Tooltip } from "@openfield/ui";
import { useQueries } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  Expand,
  ImageOff,
  type LucideIcon,
  Smartphone,
  Sparkles,
  Square,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useProviders } from "../../api/hooks/keys";
import { assetDetailQuery } from "../../api/hooks/library";
import { useModels } from "../../api/hooks/models";
import { useRunSpeed } from "../../api/hooks/provider-settings";
import { type GenerateSpeed, tooltipFor } from "../../image/composer/generate-button";
import { useAddReference } from "../../image/composer/use-reference";
import { speedFallbackHint, tightCost } from "../../lib/cost";
import { notifyError } from "../../lib/notify";
import { companyName } from "../../lib/provider";
import { askedPrice } from "../../lib/remote-price";
import { ApplyBar, KeepRest } from "./keep-rest";
import { savedValues, useKeepRestLive } from "./keep-rest-draft";
import { usePreviewFellBack } from "./keep-rest-preview";
import { MarksList } from "./marks-list";
import { encodeMaskPng } from "./mask-png";
import { ModelField } from "./model-field";
import { anyEditReady, type SavedNote, savedNote, tooLargeToMask } from "./plan";
import { PromptCard } from "./prompt-card";
import type { EditRunner } from "./runner";
import { useMaskEditBlock } from "./see-through";
import { leaveEdit, paintKeepsRest, useEditSession } from "./session";
import { SizeFields } from "./size-fields";
import { marksForApi, maskOfMarks } from "./sketch";
import { useTurnedPhoto } from "./turned";
import { useEditModel } from "./use-edit-model";

// The Edit tab's side of the panel (design gpRcEBbVNM, Image edit / Panel), under the tabs: the
// prompt card, the model, the size fields, a divider, Keep the rest, then the footer at the bottom
// with what became of the last run and Generate. While a run goes the form rests at 45% and
// Generate gives way to its progress and Stop. A phone photo stored on its side gets a note in
// place of the form (Image edit / Rotated photo), and so does an image too large for a mask.

export interface EditPanelProps {
  item: AssetListItem;
  runner: EditRunner;
  /** Shows a new image in the view: Open new image. */
  onOpen: (assetId: string) => void;
}

export function EditPanel({ item, runner, onOpen }: EditPanelProps) {
  const models = useModels().data ?? [];
  const providers = useProviders().data;
  const runSpeedFor = useRunSpeed();
  const values = useEditSession((s) => s.values);
  const batch = useEditSession((s) => s.batch);
  // Painted enough for the server to change something, as it reads the mask.
  const masked = useEditSession((s) => s.mask.changes);
  const prompt = useEditSession((s) => s.prompt);
  const references = useEditSession((s) => s.references);
  const compositeSet = useEditSession((s) => s.composite);
  const compositeAsked = useEditSession((s) => s.compositeAsked);
  const sketchComposite = useEditSession((s) => s.sketchComposite);
  const marked = useEditSession((s) => s.marks.length > 0);
  const mode = useEditSession((s) => s.mode);
  const featherPx = useEditSession((s) => s.featherPx);
  const expandPx = useEditSession((s) => s.expandPx);
  const sensitivity = useEditSession((s) => s.sensitivity);
  const navigate = useNavigate();
  const turned = useTurnedPhoto(item, true);
  const tooLarge = tooLargeToMask(item);
  // A note stands in for the form: the image can't take a mask.
  const noted = turned || tooLarge;
  // Reading the mask into a PNG, before the run is asked for.
  const [preparing, setPreparing] = useState(false);

  const { model, sketch } = useEditModel(item);
  const paintComposite = paintKeepsRest({ composite: compositeSet, compositeAsked }, model?.capabilities);
  // The picked model can't change painted areas on this image (LoTKArL864): the form stays, below
  // a note that says why, and Generate rests.
  const block = useMaskEditBlock(item, model, sketch);
  // Sketch & point keeps the rest only when asked, by the area its marks cover.
  const composite = sketch ? sketchComposite : paintComposite;
  const sends = sketch ? sketchComposite && marked : masked;
  const resolved = model ? resolveValues(model.capabilities, values, batch) : undefined;
  const base: EditBase = { assetId: item.id, width: item.width, height: item.height };
  // Held back, Generate still shows what painting this image would cost: a mask edit at its size.
  const plan: EditPlan = { base, masked: sends || !!block, ...(sketch && { sketch }) };
  const run = model ? runSpeedFor(model, editOpFor(model.capabilities, sends)) : undefined;
  const speed = run?.speed ?? "standard";
  // Sketch & point sends references too (design 42o8VYRkhr): the marks stay on this image, image 1.
  const refs = model ? referenceInputsFor(model.capabilities, references) : [];
  // The references' sizes from their details, so their price is the one the run records.
  const referenceSizes = useQueries({
    queries: refs.map((ref) => assetDetailQuery(ref.assetId)),
    combine: (results) =>
      results.flatMap((r): PixelSize[] =>
        r.data ? [{ width: r.data.asset.width, height: r.data.asset.height }] : [],
      ),
  });
  const state = editState({
    model,
    anyReady: anyEditReady(models),
    prompt,
    resolved,
    edit: plan,
    references: refs.length,
    referenceSizes,
    speed,
    askPrice: askedPrice,
  });
  const generateSpeed: GenerateSpeed | undefined =
    !model || !run
      ? undefined
      : run.fellBack
        ? { fallback: run.name, tip: speedFallbackHint(model, run) }
        : run.speed !== "standard"
          ? {
              name: run.name,
              tip: t("speed.tooltip", { speed: run.name, company: companyName(providers, model.providerId) }),
            }
          : undefined;

  // A model that can't read marks paints: Undo and the keys follow the mode that's on screen.
  useEffect(() => {
    if (mode === "sketch" && model && !model.capabilities.marks) useEditSession.getState().setMode("paint");
  }, [mode, model]);

  const busy = runner.busy || preparing;
  const saved = runner.outcome.kind === "saved";
  const session = useEditSession.getState();

  const pickModel = (next: ModelListItem) => {
    // A model whose company has no key leads to where the key goes, as in the composer (§3.4.1).
    // That leaves the edit, so it asks first when a mask or a prompt would be lost.
    if (!next.ready) leaveEdit(() => navigate("/settings/api-keys", { state: { focusKey: true } }));
    else session.setModel(next.key);
  };

  const submit = () => {
    if (state.kind !== "ready" || !model || !resolved || busy || noted || block) return;
    const session = useEditSession.getState();
    const editor = session.editor;
    if (!editor) return;
    // What the button showed is what runs, whatever changes while the limit is asked about.
    const settled = sketch
      ? { ...MASK_COMPOSITE_DEFAULTS, composite: true, sensitivity: session.sensitivity }
      : {
          composite: paintKeepsRest(session, model.capabilities),
          expandPx: session.expandPx,
          featherPx: session.featherPx,
          sensitivity: session.sensitivity,
        };
    const words = session.prompt;
    const references = session.references;
    const marks = sketch ? marksForApi(session.marks) : [];
    const marksVersion = session.marksVersion;
    const estimate = state.estimate;
    runner.submit(estimate, async () => {
      const { maskVersion, savedMask } = useEditSession.getState();
      setPreparing(true);
      let mask: Blob | string | undefined;
      try {
        // Sketch & point sends the area its marks cover, only to keep the rest. Painting sends the
        // mask, by id again while it hasn't changed since the last run saved it.
        mask = sketch
          ? sends
            ? await encodeMaskPng(maskOfMarks(marks, item.width, item.height))
            : undefined
          : savedMask?.version === maskVersion
            ? savedMask.assetId
            : await encodeMaskPng(editor.mask);
      } catch {
        notifyError(t("edit.generate.failed"));
        return null;
      } finally {
        setPreparing(false);
      }
      return {
        input: {
          baseAssetId: item.id,
          ...(mask !== undefined && { mask }),
          body: (maskAssetId) =>
            editBody(model, resolved, words, newId(), {
              base,
              ...(maskAssetId && { mask: { assetId: maskAssetId, ...settled } }),
              references: refs,
              ...(marks.length && { marks }),
            }),
        },
        count: resolved.batch,
        prompt: words,
        maskVersion,
        marksVersion,
        sketch,
        composite: mask !== undefined && settled.composite,
        references,
        estimate,
      };
    });
  };

  // After a run, the block is live on the new image compared: its own settings, previewed for free
  // until Apply. Painting the original again, it sets up the next Generate as before.
  const keep = useKeepRestLive(runner.compared);
  const kept = keep.state;
  const adjustable = keep.available;
  const locked = !!kept && !kept.available && kept.unavailable !== "not_an_edit";
  const shown = adjustable ? keep.values : locked && kept ? savedValues(kept) : null;
  // The settings on show may decide by the mask alone where the applied ones didn't, or the other way.
  const previewed = usePreviewFellBack(adjustable ? (kept ?? null) : null, adjustable ? shown : null);
  const fellBack = previewed !== undefined ? previewed : (kept?.fellBack ?? null);

  const note = savedNote(runner.outcome, runner.notKept);
  const hint =
    busy || noted || block
      ? null
      : state.kind === "blocked"
        ? state.reason
        : state.kind === "no-key" || state.kind === "needs-key"
          ? t("composer.generate.addKeyFirst")
          : null;
  const opened = runner.shown ?? runner.slots.find((s) => s.state === "done")?.assetId ?? null;
  const ready = state.kind === "ready" && !noted && !block;
  // Held back by the image, Generate still says what it would cost (LoTKArL864).
  const estimate = state.kind === "ready" || (block && state.kind === "blocked") ? state.estimate : undefined;
  const tip = ready ? tooltipFor(estimate, generateSpeed) : undefined;
  const generate = (
    <Button
      icon={Sparkles}
      price={(ready || block) && estimate ? tightCost(estimate) : undefined}
      disabled={!ready || preparing}
      onClick={submit}
      className="w-full"
    >
      {t(saved ? "edit.generate.again" : "edit.generate.label")}
    </Button>
  );

  return (
    <>
      {turned ? (
        <CantMaskNote
          assetId={item.id}
          icon={Smartphone}
          title={t("edit.turned.title")}
          body={t("edit.turned.body")}
        />
      ) : tooLarge ? (
        <CantMaskNote
          assetId={item.id}
          icon={ImageOff}
          title={t("edit.tooLarge.title")}
          body={t("edit.tooLarge.body", {
            width: item.width,
            height: item.height,
            megapixels: MASK_MAX_PIXELS / 1_000_000,
          })}
        />
      ) : (
        // Form: scrolls between the tabs and the footer (Image edit / Panel / Smart).
        <div className="flex min-h-0 w-full flex-1 flex-col gap-12 overflow-y-auto *:shrink-0">
          {block ? (
            <CantMaskNote
              assetId={item.id}
              icon={Expand}
              title={block.title}
              body={block.body}
              {...(model?.capabilities.marks && {
                action: { label: t("edit.maskEdit.useSketch"), onClick: () => session.setMode("sketch") },
              })}
            />
          ) : null}
          <PromptCard model={model} resting={busy} sketch={sketch} />
          <ModelField
            models={models}
            selected={model}
            base={base}
            composite={composite}
            sketch={sketch}
            resting={busy}
            onPick={pickModel}
          />
          {sketch ? <MarksList resting={busy} /> : null}
          <SizeFields
            model={model}
            resolved={resolved}
            base={base}
            masked={sends}
            note={!sketch}
            {...(block && { noteText: block.size })}
            resolution={sketch || !(model?.capabilities.ops.inpaint && model.capabilities.maskEdit)}
            aspect={!sketch}
            composite={composite}
            speed={speed}
            resting={busy}
            onValues={session.setValues}
            onBatch={session.setBatch}
          />
          {block ? null : <Divider className="w-full" />}
          {block ? null : kept && shown ? (
            <KeepRest
              composite={shown.keep}
              featherPx={shown.featherPx}
              expandPx={shown.expandPx}
              sensitivity={shown.sensitivity}
              resting={busy}
              afterRun={saved}
              live={adjustable}
              locked={locked}
              sketch={kept.start === "marks" || (locked && sketch)}
              note={
                locked ? kept.note : shown.keep && fellBack ? t(`keepRest.maskOnly.${fellBack}`) : undefined
              }
              maskOnly={shown.keep && !!fellBack}
              onComposite={(on) => keep.set({ keep: on })}
              onSensitivity={(value) => keep.set({ sensitivity: value })}
              onFeatherPx={(px) => keep.set({ featherPx: px })}
              onExpandPx={(px) => keep.set({ expandPx: px })}
              {...(adjustable && { onSaveResult: () => void keep.save(onOpen) })}
              savingResult={keep.busy === "save"}
              applyBar={
                keep.pending ? (
                  <ApplyBar
                    saveNew={!shown.keep}
                    busy={!!keep.busy}
                    onDiscard={keep.discard}
                    onApply={() => void (shown.keep ? keep.apply() : keep.save(onOpen))}
                  />
                ) : null
              }
            />
          ) : (
            <KeepRest
              composite={composite}
              featherPx={featherPx}
              expandPx={expandPx}
              sensitivity={sensitivity}
              resting={busy}
              afterRun={saved}
              sketch={sketch}
              {...(model?.capabilities.maskEdit && {
                nativeOff: t("edit.keep.nativeOff", { model: model.displayName }),
              })}
              onComposite={sketch ? session.setSketchComposite : session.setComposite}
              onSensitivity={session.setSensitivity}
              onFeatherPx={session.setFeatherPx}
              onExpandPx={session.setExpandPx}
            />
          )}
        </div>
      )}
      {/* Footer: a column at the panel's bottom, 10 apart, pinned while the form scrolls. */}
      <div className="mt-auto flex w-full shrink-0 flex-col justify-end gap-10">
        {note && !busy && !noted ? <SavedNoteRow note={note} /> : null}
        {hint ? (
          <p className="w-full text-center text-caption font-normal text-text-tertiary">{hint}</p>
        ) : null}
        {saved && opened && !busy && !noted ? (
          <Button
            variant="secondary"
            size="l"
            icon={ArrowUpRight}
            onClick={() => onOpen(opened)}
            className="w-full"
          >
            {t("edit.generate.open")}
          </Button>
        ) : null}
        {runner.busy ? (
          <Working count={runner.slots.length} onStop={runner.stop} />
        ) : tip ? (
          <Tooltip content={tip}>{generate}</Tooltip>
        ) : (
          generate
        )}
      </div>
    </>
  );
}

/** Image edit / Saved note: the check, or the alert in danger when not all of it went as asked. */
function SavedNoteRow({ note }: { note: SavedNote }) {
  const Icon = note.tone === "done" ? CircleCheck : CircleAlert;
  return (
    <div role="status" className="flex w-full items-center gap-8 px-2">
      <Icon
        size={14}
        aria-hidden
        className={cn("shrink-0", note.tone === "done" ? "text-text-secondary" : "text-danger")}
      />
      <p className="min-w-0 flex-1 text-caption text-text-secondary">{note.text}</p>
    </div>
  );
}

/** Image edit / Generate / Working: the spinner, how many are on their way, and Stop. */
function Working({ count, onStop }: { count: number; onStop: () => void }) {
  return (
    <div className="flex h-40 w-full items-center gap-10">
      <Spinner size={16} className="text-text-secondary" />
      <span role="status" className="min-w-0 flex-1 text-small font-medium text-text-secondary">
        {t("edit.generate.working", { count })}
      </span>
      <Button variant="secondary" size="m" icon={Square} onClick={onStop}>
        {t("edit.generate.stop")}
      </Button>
    </div>
  );
}

/**
 * Image edit / Rotated photo, in place of the form: a phone photo stored on its side can't take a
 * mask yet (masks.turned), though it can still go into a new image as a reference. An image past
 * the mask's size limit says so the same way.
 */
function CantMaskNote({
  assetId,
  icon: Icon,
  title,
  body,
  action,
}: {
  assetId: string;
  icon: LucideIcon;
  title: string;
  body: string;
  /** In place of Use as reference: another way to make the change (Use Sketch & point). */
  action?: { label: string; onClick: () => void };
}) {
  const addReference = useAddReference();
  return (
    <div className="flex w-full shrink-0 flex-col items-center rounded-14 bg-surface px-16 py-28">
      {/* Message */}
      <div className="flex w-full flex-col items-center gap-12">
        <div className="flex size-40 items-center justify-center rounded-full bg-elevated-2">
          <Icon size={18} aria-hidden className="text-text-tertiary" />
        </div>
        <div className="flex w-full flex-col items-center gap-4">
          <p className="w-full text-center text-body-strong text-text-primary">{title}</p>
          <p className="w-full text-center text-small leading-[1.45] text-text-secondary">{body}</p>
        </div>
        <Button variant="ghost" size="s" onClick={action?.onClick ?? (() => addReference(assetId))}>
          {action?.label ?? t("edit.turned.useAsReference")}
        </Button>
      </div>
    </div>
  );
}
