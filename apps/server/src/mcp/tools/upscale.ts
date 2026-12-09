import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { upscaleProblem } from "@openfield/canvas/nodes/upscale/spec";
import {
  type CostEstimate,
  type ModelKey,
  newId,
  RESOLUTION_TIERS,
  upscaleSize,
  upscaleStep,
} from "@openfield/core";
import { getCanvas } from "@openfield/db";
import { z } from "zod";
import { readDocument } from "../../canvas/documents";
import { upscaleRequest } from "../../routes/upscale";
import { actorOf, canvasField, resolveCanvas } from "../canvas";
import { approveSpend, checkSpend, priceOf, spendFields, spendMode } from "../guard";
import { explain, guarded, Refusal, reply, type ToolContext } from "../kit";
import { IMAGE_REF_HINT, resolveImage } from "../refs";
import { pickModel } from "../request";
import { describeRun } from "../runs";
import { DEFAULT_WAIT_S, waitField, waitForRuns } from "../wait";

// Upscaling: one image in, a larger copy of it out, made by a model that upscales (Nano Banana 3).
// No words: the picture stays the same. 8K from a small image goes through 2K first, priced and
// run as two steps. With a canvas, the new image lands there as an Upload node.

type Started = { stop: CallToolResult } | { stop?: undefined; runId: string; estimate: CostEstimate };

export function upscaleTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "upscale",
    {
      title: "Upscale an image",
      description:
        "Makes a larger, sharper copy of an image, for models with upscale in list_models (Nano Banana 3). No prompt: the picture stays the same. " +
        "to is the size it comes out at: 2K, 4K or 8K on its long side. 8K needs a 2K image, so a smaller one goes to 2K first and then to 8K, priced as both. " +
        "The new image lands in the library linked to the one it came from. With canvas, it's also added to that canvas as an Upload node. " +
        "Costs money: check the price with dryRun first.",
      inputSchema: {
        image: z.string().describe(`The image to upscale. ${IMAGE_REF_HINT}`),
        to: z
          .enum(RESOLUTION_TIERS)
          .describe(
            'The size it comes out at: "2K", "4K" or "8K", one of the tiers under upscale in list_models.',
          ),
        model: z
          .string()
          .optional()
          .describe(
            "A model with upscale in list_models. Default: the person's default, if it can, else the first that can.",
          ),
        canvas: z
          .string()
          .optional()
          .describe(`Optional: also put the new image on this canvas, as an Upload node. ${canvasField}`),
        near: z
          .string()
          .optional()
          .describe("With canvas: a node id to place it to the right of. Default: a free spot."),
        ...spendFields,
        wait: waitField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    guarded(ctx, "upscale", async (args, extra) => {
      if (args.near && !args.canvas)
        throw new Refusal("near only places the image on a canvas. Pass canvas too.");
      const key = upscaleModel(ctx, args.model);
      const model = ctx.svc.models.get(key)!;
      const rules = model.capabilities.upscale!;
      if (!rules.tiers.includes(args.to)) {
        throw new Refusal(`${model.displayName} upscales to ${list(rules.tiers)}, not ${args.to}.`);
      }
      const canvas = args.canvas ? resolveCanvas(ctx, args.canvas) : undefined;
      // Checked before anything is spent, so a wrong node never costs an upscale.
      if (canvas && args.near && !nodeOn(ctx, canvas.id, args.near)) {
        throw new Refusal(
          `There's no node ${args.near} on ${canvas.name}. Call get_canvas for its node ids.`,
        );
      }
      const image = await resolveImage(ctx, args.image);
      // Too small, too large or already that size: said as the canvas node says it.
      const problem = upscaleProblem(model, args.to, { width: image.width, height: image.height });
      if (problem) throw new Refusal(problem.message);
      const request = upscaleRequest({
        idempotencyKey: newId(),
        model: key,
        image: image.id,
        to: args.to,
        source: "api",
      });
      const mode = spendMode(ctx, "make_images");
      // The image is checked against the model's size rules here, before anyone is asked to pay.
      const first = await ctx.svc.runner.quote(request);
      const size = { width: image.width, height: image.height };
      const via = upscaleStep(rules, args.to, size);
      const out = upscaleSize(rules, args.to, size);
      const note = `${size.width} × ${size.height} to ${out.width} × ${out.height}${via ? `, through ${via} first` : ""}.`;
      const asked = await approveSpend(ctx, extra, first.estimate, args, {
        mode,
        what: `upscale an image to ${args.to}`,
        note,
      });
      if ("stop" in asked) return asked.stop;
      const started = await ctx.svc.agents.spending(async (): Promise<Started> => {
        const quote = await ctx.svc.runner.quote(request);
        // A dry run says what it would come out at too.
        const stop = checkSpend(ctx, quote.estimate, { ...args, confirmCost: asked.confirmCost }, mode, {
          upscaled: { from: size, to: args.to, size: out, ...(via && { via }) },
        });
        if (stop) return { stop };
        const accepted = await ctx.svc.runner.createJobSet(request, { agent: ctx.session.client });
        return { runId: accepted.jobSet.id, estimate: quote.estimate };
      });
      if (started.stop) return started.stop;
      await waitForRuns(ctx, [started.runId], args.wait ?? DEFAULT_WAIT_S, extra);
      const { summary, blocks } = await describeRun(ctx, started.runId, { previews: true });
      const made = summary.images[0]?.assetId;
      // The image is made and paid for: a canvas that refuses it only gets a note, never a refusal.
      let placed: string | undefined;
      let canvasNote: string | undefined;
      if (canvas && made) {
        try {
          placed = place(ctx, canvas.id, made, args.near);
        } catch (error) {
          canvasNote = `The image is in the library, but it couldn't be added to ${canvas.name}: ${explain(error, (msg, data) => ctx.svc.logger.warn(msg, data))} Add it with edit_canvas.`;
        }
      } else if (canvas) {
        canvasNote =
          "Nothing was added to the canvas: the upscale isn't done yet. Call wait_for, then add it with edit_canvas.";
      }
      return reply(
        {
          ...summary,
          upscaled: { from: size, to: args.to, size: out, ...(via && { via }) },
          ...(placed && { canvas: { canvasId: canvas!.id, nodeId: placed } }),
          ...(canvasNote && { canvasNote }),
          price: priceOf(started.estimate),
        },
        blocks,
      );
    }),
  );
}

/** The model asked for, which must upscale, or the first ready one that does. */
function upscaleModel(ctx: ToolContext, requested: string | undefined): ModelKey {
  if (requested) {
    const key = pickModel(ctx, requested);
    if (!ctx.svc.models.get(key)?.capabilities.upscale) {
      throw new Refusal(
        `${ctx.svc.models.get(key)?.displayName ?? key} can't upscale. Call list_models for one with upscale.`,
      );
    }
    return key;
  }
  const { models } = ctx.svc.models.list();
  const usable = models.filter((m) => m.ready && m.enabled && m.capabilities.upscale);
  const preferred = ctx.svc.settings.get().defaultModel;
  const model = usable.find((m) => m.key === preferred) ?? usable[0];
  if (!model) {
    throw new Refusal(
      "No model that upscales is ready. Nano Banana 3 can, with a Google key in Openfield, Settings > API keys.",
    );
  }
  return model.key;
}

/** Whether the canvas has this node. */
function nodeOn(ctx: ToolContext, canvasId: string, nodeId: string): boolean {
  const row = getCanvas(ctx.svc.db, canvasId);
  return !!row && readDocument(row.graph).nodes.some((n) => n.id === nodeId);
}

/** Adds the new image to the canvas as an Upload node, next to `near` when given. */
function place(ctx: ToolContext, canvasId: string, assetId: string, near: string | undefined): string {
  const { aliases } = ctx.svc.canvases.edit(
    canvasId,
    [
      {
        op: "add_node",
        as: "up",
        type: "image.upload",
        params: { assetIds: [assetId] },
        ...(near && { near }),
      },
    ],
    actorOf(ctx),
  );
  return aliases.up!;
}

const list = (tiers: readonly string[]) =>
  tiers.length > 1 ? `${tiers.slice(0, -1).join(", ")} or ${tiers.at(-1)}` : (tiers[0] ?? "");
