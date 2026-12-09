import { type CostEstimate, newId, t, type UpscaleBody } from "@openfield/core";
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { useEditRun } from "../api/hooks/edit";
import { errorMessage } from "../api/raw";
import { notify, notifyError } from "../lib/notify";
import { runOutcome } from "./edit/plan";
import { useSpendGuard } from "./edit/spend-guard";

// Upscale from the Info tab (design 2qyvgfDQga, KVEjVLrYwK): its own run, apart from the Edit tab's,
// so nothing about masks or prompts comes into it. While it goes, the Upscale button says so; once
// the new image is saved, the view opens it on Info, where it says where it came from.

interface Asked {
  /** The image upscaled: the view opens the new one only while it's still showing this. */
  source: string;
  body: UpscaleBody;
  estimate: CostEstimate | undefined;
}

export interface UpscaleRun {
  /** Asking for it or running: the button rests, with its spinner. */
  busy: boolean;
  /** The tier being made, while busy. */
  tier: string | undefined;
  upscale: (
    source: string,
    body: Omit<UpscaleBody, "idempotencyKey">,
    estimate: CostEstimate | undefined,
  ) => void;
  /** The spending limit's dialog, for the view to render. */
  dialog: ReactNode;
}

export function useUpscaleRun(onDone: (source: string, assetId: string, tier: string) => void): UpscaleRun {
  const { run, starting, start, reset } = useEditRun({
    onStopFailed: (error) => notifyError(errorMessage(error)),
  });
  const guard = useSpendGuard();
  const asked = useRef<Asked | null>(null);
  // From the click to the end of its run, so a second click does nothing. A ref, as that click can
  // land before any render.
  const inFlight = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;

  const { check } = guard;
  const send = useCallback(
    (request: Asked) => {
      if (inFlight.current) return;
      inFlight.current = true;
      void check(
        request.estimate,
        () => {
          asked.current = request;
          start(
            { upscale: request.body },
            {
              onError: (error) => {
                inFlight.current = false;
                notifyError(errorMessage(error));
              },
            },
          );
        },
        () => {
          inFlight.current = false;
        },
      );
    },
    [check, start],
  );

  const upscale = useCallback(
    (source: string, body: Omit<UpscaleBody, "idempotencyKey">, estimate: CostEstimate | undefined) =>
      send({ source, body: { ...body, idempotencyKey: newId() }, estimate }),
    [send],
  );

  const outcome = runOutcome(run);
  // Once per run: asked is let go the first time it ends.
  useEffect(() => {
    const request = asked.current;
    if (
      !run ||
      !request ||
      (outcome.kind !== "saved" && outcome.kind !== "failed" && outcome.kind !== "stopped")
    )
      return;
    inFlight.current = false;
    asked.current = null;
    const assetId = run.jobs.find((job) => job.status === "succeeded" && job.assetId)?.assetId;
    reset();
    if (outcome.kind === "saved" && assetId) done.current(request.source, assetId, request.body.to ?? "");
    else if (outcome.kind === "failed")
      // A new key: the same upscale asked for again is a new run, not the one that came to nothing.
      notify(t("upscale.failed"), {
        tone: "danger",
        action: {
          label: t("actions.tryAgain"),
          onClick: () => send({ ...request, body: { ...request.body, idempotencyKey: newId() } }),
        },
      });
  }, [run, outcome.kind, reset, send]);

  return {
    busy: starting || outcome.kind === "working",
    tier: asked.current?.body.to,
    upscale,
    dialog: guard.dialog,
  };
}
