import { nodeTitle } from "@openfield/canvas/engine/describe";
import {
  type UpscaleParams,
  upscaleCapable,
  upscaleModelKeyOf,
  upscaleSpec,
  upscaleTierOf,
} from "@openfield/canvas/nodes/upscale/spec";
import { incomingEdges } from "@openfield/canvas/store/graph";
import { type ResolutionTier, t } from "@openfield/core";
import { cn, Segmented, SegmentedItem } from "@openfield/ui";
import { Info } from "lucide-react";
import { useId } from "react";
import { useNavigate } from "react-router";
import { useStore } from "zustand";
import { LayersModelPicker, PriceRow } from "../../../detail/layers/layers-panel";
import { useCanvasEngineContext, useNodeAnalysis } from "../../engine/engine-store";
import { useCanvas, useLocked, useNodeFrame, useReadOnly } from "../../store/context";
import { cardMedia } from "../generate/card-media";
import { nodeRegistry } from "../registry";
import { InspectorRun, LOCKED_DIM } from "../shell/inspector-parts";
import { AssetImage } from "../shell/thumb";
import { useNodeDisplay, useParsedParams, useRunNode, useSetParams } from "../shell/use-node";
import { upscalePrice } from "./price";

// Canvas / Inspector / Upscale (design skTEoWuBgt): the image coming in, the model (only models
// that upscale) with a note that there are no words to give, "Upscale to" as a segmented row of the
// model's tiers, the price box with each step a small image goes through, then Run.

/** The canvas settings' field labels: 12/500, tertiary. */
const LABEL = "text-caption font-medium text-text-tertiary";

export function UpscaleInspector({ nodeId }: { nodeId: string }) {
  const ctx = useCanvasEngineContext();
  const frame = useNodeFrame(nodeId);
  const params = useParsedParams<UpscaleParams>(nodeId, upscaleSpec, ctx);
  const setParams = useSetParams(nodeId);
  const analysis = useNodeAnalysis(nodeId);
  const display = useNodeDisplay(nodeId);
  const run = useRunNode(nodeId);
  const navigate = useNavigate();
  const label = useId();
  const readOnly = useReadOnly();
  const locked = useLocked(nodeId);
  const resting = readOnly || locked;
  const images = analysis?.baseImages ?? [];
  const image = images[0] ?? null;
  // Exact sizes only: a thumbnail's stand-in would show, check and price the wrong image.
  const known = useStore(cardMedia, (s) => s.dims);
  const sizes = images.map((id) => {
    const size = known[id];
    return size && !size.approx ? { width: size.w, height: size.h } : undefined;
  });
  const from = useCanvas((s) => {
    const source = incomingEdges(s.doc, nodeId, "image")[0]?.source;
    const node = source ? s.doc.nodes[source] : undefined;
    return node ? nodeTitle(node, nodeRegistry) : null;
  });
  const models = ctx.models.filter(upscaleCapable);
  const key = upscaleModelKeyOf(params.model, ctx);
  const model = ctx.model(key);
  const rules = model?.capabilities.upscale;
  const tier = upscaleTierOf(model, params.to);
  const estimate = analysis?.blocker ? null : (analysis?.estimate ?? null);
  const price = model && tier ? upscalePrice(model, tier, sizes, estimate) : null;
  // Why it can't run, said where the price would be (as the Edit inspector says it under the model).
  const refused = analysis?.blocker?.kind === "upscale_input" ? analysis.blocker.message : null;
  const busy = display.state === "queued" || display.state === "running";

  if (!frame) return null;
  const size = sizes[0];
  const subtitle = !from
    ? t("canvas.nodes.upscale.noImage")
    : images.length > 1
      ? t("canvas.nodes.upscale.fromMany", { name: from, count: images.length })
      : size
        ? t("canvas.nodes.upscale.from", {
            name: from,
            width: String(size.width),
            height: String(size.height),
          })
        : t("canvas.nodes.upscale.fromNode", { name: from });
  const dim = locked ? LOCKED_DIM : undefined;
  return (
    <>
      {/* Input card */}
      <div className={cn("flex w-full items-center gap-12 rounded-14 bg-surface p-12", dim)}>
        <span className="relative size-40 shrink-0 overflow-hidden rounded-8 bg-elevated-2">
          {image ? <AssetImage assetId={image} height={40} className="size-full" /> : null}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 rounded-8 inset-ring inset-ring-border"
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="text-small font-medium text-text-primary">{t("canvas.nodes.upscale.image")}</span>
          <span className="truncate text-caption text-text-tertiary">{subtitle}</span>
        </div>
      </div>
      {/* Model: the field, then the note, 6 apart. */}
      <div className={cn("flex w-full flex-col gap-6", dim)}>
        <div className="flex w-full flex-col gap-8 px-2 py-4">
          <span className={LABEL}>{t("canvas.nodes.inspector.model")}</span>
          <LayersModelPicker
            models={models}
            selected={model}
            onPick={(next) => {
              if (resting) return;
              // A model whose company has no key leads to where the key goes, as in the composer.
              if (!next.ready) navigate("/settings/api-keys", { state: { focusKey: true } });
              else if (next.key !== model?.key) setParams({ model: next.key });
            }}
          />
        </div>
        <div className="flex w-full items-center gap-6 px-2">
          <Info size={12} aria-hidden className="shrink-0 text-text-tertiary" />
          <p className="min-w-0 flex-1 text-caption text-text-tertiary">
            {models.length === 1 && model
              ? t("canvas.nodes.upscale.noteOnly", { model: model.displayName })
              : t("canvas.nodes.upscale.note")}
          </p>
        </div>
      </div>
      {/* Upscale to */}
      {rules && tier ? (
        <div className={cn("flex w-full flex-col gap-8 px-2 py-4", dim)}>
          <span id={label} className={LABEL}>
            {t("canvas.nodes.upscale.to")}
          </span>
          <Segmented
            value={tier}
            aria-labelledby={label}
            onValueChange={(next) => {
              if (!resting && next) setParams({ to: next as ResolutionTier });
            }}
          >
            {rules.tiers.map((option) => (
              <SegmentedItem key={option} value={option}>
                {option}
              </SegmentedItem>
            ))}
          </Segmented>
        </div>
      ) : null}
      {refused ? (
        <p role="note" className={cn("w-full px-2 text-caption text-danger", dim)}>
          {refused}
        </p>
      ) : null}
      {/* Price */}
      {price ? (
        <div className={cn("flex w-full shrink-0 flex-col gap-8 rounded-14 bg-surface p-12", dim)}>
          {price.rows.map((row) => (
            <PriceRow key={row.label} label={row.label} value={row.value} />
          ))}
          {price.note ? (
            <p className="w-full text-caption leading-[1.45] text-text-tertiary">{price.note}</p>
          ) : null}
        </div>
      ) : null}
      <InspectorRun
        // Nothing to price while the image can't go to this size.
        estimate={refused ? null : (analysis?.estimate ?? null)}
        models={[model]}
        disabled={readOnly || busy || !!analysis?.blocker}
        locked={locked}
        onRun={(anchor, bypassCache) => void run("node", { anchor, bypassCache })}
      />
    </>
  );
}
