import { EMPTY_ENGINE_CONTEXT } from "@openfield/canvas/engine/context-base";
import type { NodeDisplay } from "@openfield/canvas/engine/types";
import {
  UPSCALE_HEIGHT,
  type UpscaleParams,
  upscaleModelKeyOf,
  upscaleSpec,
  upscaleTierOf,
} from "@openfield/canvas/nodes/upscale/spec";
import { type ResolutionTier, t } from "@openfield/core";
import { IconButton } from "@openfield/ui";
import {
  Check,
  CircleAlert,
  CircleStop,
  Clock3,
  Ellipsis,
  Info,
  Loader,
  Lock,
  Maximize2,
} from "lucide-react";
import { memo } from "react";
import { useStore } from "zustand";
import { useNodeAnalysis } from "../../engine/engine-store";
import { useCanvas, useNodeResult, useNodeRuntime, useReadOnly } from "../../store/context";
import { CardImage, CardPill, type CardPillProps } from "../generate/card";
import { cardMedia } from "../generate/card-media";
import type { NodeComponentProps } from "../registry";
import { CollapsedStatus } from "../shell/collapsed-card";
import { BlockedMessage, CanceledMessage, FailedMessage, StopButton } from "../shell/image-card";
import { NodeShell, useCardMenu } from "../shell/node-shell";
import { RunPill } from "../shell/run-pill";
import { clock, useElapsed } from "../shell/state-band";
import { useNodeBasics, useNodeDisplay, useParsedParams } from "../shell/use-node";

// Canvas / Node / Upscale (design skTEoWuBgt): the Layers card's image, 320 × 240, with a port
// either side of its middle. Before a run the image coming in waits under the scrim with Run in the
// middle; while it runs a band of light sweeps across it; once done it shows the larger image with
// its tier and size ("8K · 7008 × 9344"). Failed, blocked and stopped say so over the image, as an
// image card does. The model and the size it goes to live in its side sheet (upscale-inspector.tsx).

export const UpscaleNode = memo(function UpscaleNode(props: NodeComponentProps) {
  const { id } = props;
  const basics = useNodeBasics(id);
  const ctx = basics?.ctx ?? EMPTY_ENGINE_CONTEXT;
  const params = useParsedParams<UpscaleParams>(id, upscaleSpec, ctx);
  const result = useNodeResult(id);
  const display = useNodeDisplay(id);
  const made = result?.assetIds[0] ?? null;
  const dims = useStore(cardMedia, (s) => {
    const size = made ? s.dims[made] : undefined;
    return size && !size.approx ? size : undefined;
  });
  const model = ctx.model(upscaleModelKeyOf(params.model, ctx));
  const tier = upscaleTierOf(model, params.to);

  if (!basics) return null;
  const { frame } = basics;
  const name = frame.title?.trim() || t(upscaleSpec.label);
  const label = madeLabel(tier, dims);

  return (
    <NodeShell
      {...props}
      variant="card"
      spec={upscaleSpec}
      title={frame.title}
      collapsed={frame.collapsed}
      changed={display.state === "stale"}
      fanOut={display.fanOut}
      inspectable
      collapsedMeta={
        <span className="truncate text-caption text-text-secondary">
          {made && label ? label : t(upscaleSpec.description)}
        </span>
      }
      collapsedStatus={<CollapsedStatus display={display} />}
      thumbs={result?.assetIds ?? []}
    >
      <UpscaleCard
        id={id}
        name={name}
        selected={props.selected}
        display={display}
        params={params}
        label={label}
      />
    </NodeShell>
  );
});

/** "8K · 7008 × 9344" once the image's size is known, else just the tier. */
function madeLabel(tier: ResolutionTier | undefined, dims: { w: number; h: number } | undefined) {
  if (!tier) return null;
  return dims
    ? t("canvas.nodes.upscale.pill", { tier, width: String(dims.w), height: String(dims.h) })
    : tier;
}

interface UpscaleCardProps {
  id: string;
  name: string;
  selected: boolean;
  display: NodeDisplay;
  params: UpscaleParams;
  label: string | null;
}

/** Card (sSJfv7siXk): Media only. */
function UpscaleCard({ id, name, selected, display, params, label }: UpscaleCardProps) {
  const basics = useNodeBasics(id);
  const ctx = basics?.ctx ?? EMPTY_ENGINE_CONTEXT;
  const analysis = useNodeAnalysis(id);
  const result = useNodeResult(id);
  const menu = useCardMenu();
  const readOnly = useReadOnly();
  const solo = useCanvas((s) => s.selection.nodeIds.length === 1);
  const key = upscaleModelKeyOf(params.model, ctx);
  const model = ctx.model(key);
  const made = result?.assetIds[0] ?? null;
  const state = display.state;
  const busy = state === "queued" || state === "running";
  // The larger image once there is one, else the image coming in.
  const shown =
    (state === "done" || state === "stale" || display.locked ? made : null) ??
    analysis?.baseImages?.[0] ??
    made;
  // Never run: the image waits under the scrim with Run in the middle.
  const ready = !busy && !made && (state === "idle" || state === "stale" || state === "done");
  const run = (
    <RunPill
      id={id}
      name={name}
      estimate={analysis?.estimate ?? null}
      blocker={display.blocker}
      upToDate={analysis?.upToDate ?? false}
      seedless
      models={[model]}
      primary
      className={ready ? "relative" : undefined}
    />
  );

  return (
    <div className="of-card of-layers" data-bars={(selected && solo) || !!menu?.isOpen || undefined}>
      <div className="of-layers-media" data-ready={ready || undefined}>
        {shown ? <CardImage assetId={shown} height={UPSCALE_HEIGHT} contain={false} opacity={1} /> : null}
        {ready || busy || (state !== "done" && state !== "stale" && state !== "idle") ? (
          <div aria-hidden className="of-layers-scrim" />
        ) : null}
        {state === "running" ? <div aria-hidden className="of-layers-sweep" /> : null}
        {ready ? (
          run
        ) : (
          <>
            <div className="of-layers-top" data-paint="dark">
              <UpscalePill id={id} display={display} label={made ? label : null} />
              <span className="h-1 flex-1" />
              {readOnly ? null : (
                <IconButton
                  variant="overlay"
                  size={32}
                  icon={Ellipsis}
                  label={t("canvas.nodes.menu.label")}
                  className="of-reveal nodrag"
                  onClick={(event) => {
                    event.stopPropagation();
                    menu?.open(event.currentTarget);
                  }}
                />
              )}
            </div>
            <MediaMessage id={id} display={display} model={key} />
            <div className="of-layers-action" data-paint="dark">
              {busy ? (
                <StopButton id={id} name={name} cancel={state === "queued"} />
              ) : (
                <span className="of-reveal">{run}</span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** The pill over the image: "8K · 7008 × 9344" when done, else the state. */
function UpscalePill({ id, display, label }: { id: string; display: NodeDisplay; label: string | null }) {
  const runtime = useNodeRuntime(id);
  const running = display.state === "running";
  const elapsed = useElapsed(runtime?.startedAt ?? null, running);
  const pill = ((): CardPillProps => {
    switch (display.state) {
      case "queued":
        return { icon: Clock3, label: t("canvas.nodes.state.waiting") };
      case "running":
        return {
          icon: Loader,
          spin: true,
          label: t("canvas.nodes.upscale.upscaling"),
          value: clock(elapsed),
        };
      case "failed":
        return { icon: CircleAlert, tone: "danger", label: t("canvas.nodes.card.failed") };
      case "blocked":
        return { icon: Info, label: t("canvas.nodes.card.cantRun") };
      case "canceled":
        return { icon: CircleStop, label: t("canvas.nodes.card.canceled") };
      case "stale":
        return {
          dot: true,
          label:
            display.chip === "older_settings"
              ? t("canvas.nodes.state.olderSettings")
              : t("canvas.nodes.state.inputsChanged"),
        };
      default:
        if (display.locked) return { icon: Lock, label: t("canvas.nodes.state.locked") };
        return label ? { icon: Maximize2, label } : { icon: Check, label: t("canvas.nodes.state.upToDate") };
    }
  })();
  return <CardPill {...pill} />;
}

/** What went wrong or what it needs, over the image: the image card's own messages. */
function MediaMessage({ id, display, model }: { id: string; display: NodeDisplay; model: string | null }) {
  const message =
    display.state === "failed" ? (
      <FailedMessage id={id} model={model} overImage />
    ) : display.state === "blocked" && display.blocker ? (
      <BlockedMessage id={id} blocker={display.blocker} overImage />
    ) : display.state === "canceled" ? (
      <CanceledMessage id={id} overImage />
    ) : null;
  return message ? <div className="of-layers-message">{message}</div> : null;
}
