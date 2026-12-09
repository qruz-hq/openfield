import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatCost, type ModelListItem } from "@openfield/core";
import { estimate, pricedOp, resolveProviderSettings, speedLabel } from "@openfield/providers/manifest";
import { z } from "zod";
import { priceOf } from "../guard";
import { guarded, reply, type ToolContext } from "../kit";
import { buildRequest, imageRequestFields } from "../request";
import { editOf, speedNameFor } from "../runs";
import { modelName } from "./generate";

// Which models there are, what each can do and what it costs.

const OPS: [keyof ModelListItem["capabilities"]["ops"], string][] = [
  ["textToImage", "make images from text"],
  ["imageEdit", "edit an image"],
  ["inpaint", "edit part of an image with a mask"],
  ["outpaint", "extend an image"],
  ["upscale", "upscale an image (upscale)"],
  ["removeBackground", "remove the background"],
  ["decomposeLayers", "separate an image into layers (separate_layers)"],
];

export function modelTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_models",
    {
      title: "List models",
      description:
        "The image models Openfield has, with what each can do, its sizes and qualities, and its price per image at the speed the person chose. Only models marked ready can run; the others need a key in Openfield's settings. " +
        "masks says whether a model takes a mask itself. One that can edit but doesn't still accepts a mask: it edits the whole image, then Openfield puts back everything outside the mask. " +
        "maskLimits, when present, are the images that model changes painted areas on: at most maxMegapixels, the short side at least minSide, no longer than maxRatio to 1, and opaque when it says so (Nano Banana 3: about 4 MP, 512, 8:1, opaque). Past them, pick another model that takes a mask, or edit the whole image. " +
        "options are a model's own settings for generate_image's options; transparent says it can make a transparent background; upscale gives the sizes the upscale tool goes to.",
      inputSchema: {
        readyOnly: z.boolean().optional().describe("Only models that can run now. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "list_models", async ({ readyOnly }) => {
      const { models } = ctx.svc.models.list();
      const defaultModel = ctx.svc.settings.get().defaultModel;
      const rows = models
        .filter((m) => !readyOnly || (m.ready && m.enabled))
        .map((m) => describeModel(ctx, m, m.key === defaultModel));
      return reply({ defaultModel, models: rows });
    }),
  );

  server.registerTool(
    "estimate",
    {
      title: "Estimate a price",
      description:
        "What generate_image would cost for these settings, without making anything. Reference images are brought into the library to check them, and a mask is saved for its image. For an edit it also says what will change.",
      inputSchema: imageRequestFields,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guarded(ctx, "estimate", async (args) => {
      const request = await buildRequest(ctx, args);
      const quote = await ctx.svc.runner.quote(request);
      const edit = editOf(quote.request, modelName(ctx, request.model));
      return reply({
        model: request.model,
        count: request.batch,
        ...(edit && { op: quote.request.op, edit }),
        speed: speedNameFor(ctx, request.model, quote.request.speed),
        price: priceOf(quote.estimate),
      });
    }),
  );
}

function describeModel(ctx: ToolContext, m: ModelListItem, isDefault: boolean) {
  const caps = m.capabilities;
  const { schema, stored } = ctx.svc.providerSettings.forRun(m.providerId);
  const { speed } = resolveProviderSettings(schema, stored, m, pricedOp("generate"));
  const perImage = estimate(m, { op: "generate", batch: 1, prompt: "", speed });
  return {
    key: m.key,
    name: m.displayName,
    ...(m.description && { about: m.description }),
    company: ctx.svc.credentials.provider(m.providerId).meta.displayName,
    ready: m.ready && m.enabled,
    ...(!m.enabled ? { note: "Turned off in Settings > Models." } : !m.ready ? { note: "Needs a key." } : {}),
    ...(isDefault && { default: true }),
    can: OPS.filter(([op]) => caps.ops[op]).map(([, words]) => words),
    masks: caps.ops.inpaint,
    ...(caps.maskEdit && {
      maskLimits: {
        maxMegapixels: Math.round(caps.maskEdit.maxPixels / 100_000) / 10,
        minSide: caps.maskEdit.minSide,
        maxRatio: caps.maskEdit.maxRatio,
        opaque: caps.maskEdit.opaque,
        // Whether Keep the rest is on when an edit doesn't say (composite).
        keepRestByDefault: caps.maskEdit.keepRest,
      },
    }),
    ...(caps.marks && { marks: caps.marks.kinds }),
    ...(caps.layers && {
      layers: {
        sizes: caps.layers.sizes,
        most: caps.layers.maxLayers,
        // The most layers is a number separate_layers and a Layers node take (maxLayers).
        ...(caps.layers.choose && {
          choose: {
            min: caps.layers.choose.min,
            max: caps.layers.maxLayers,
            default: caps.layers.choose.default,
          },
        }),
        ...(caps.layers.text && { text: true }),
        // The count includes the background, named Background, the rest Layer 1, Layer 2 and up.
        ...(caps.layers.countsBase && { countsBase: true }),
      },
    }),
    ...(caps.upscale && {
      upscale: {
        tiers: caps.upscale.tiers,
        default: caps.upscale.default,
        ...(caps.upscale.steps?.length && {
          steps: caps.upscale.steps.map((s) => `${s.tier} from a small image goes through ${s.via} first`),
        }),
      },
    }),
    ...(caps.transparency && { transparent: true }),
    ...(caps.extraSchema && { options: optionsOf(caps.extraSchema) }),
    ...(caps.batch.groupOption && { relatedSet: true }),
    size:
      caps.size.mode === "aspect"
        ? { aspects: caps.size.ratios, default: caps.size.default }
        : caps.size.mode === "enum"
          ? { sizes: caps.size.sizes.map((s) => `${s.width}x${s.height}`), auto: caps.size.allowAuto }
          : { free: `${caps.size.minEdge} to ${caps.size.maxEdge} px, multiples of ${caps.size.multipleOf}` },
    ...(caps.resolution && {
      resolutions: caps.resolution.tiers,
      defaultResolution: caps.resolution.default,
    }),
    ...(caps.quality && {
      qualities: caps.quality.levels.map((l) => ({ id: l.id, name: l.label })),
      defaultQuality: caps.quality.default,
    }),
    maxImages: caps.batch.max,
    references: caps.references.supported ? caps.references.max : 0,
    seeds: caps.seed.supported,
    negativePrompt: caps.negativePrompt,
    speed: speedLabel(m, schema, speed),
    pricePerImage: perImage.confidence === "unknown" ? null : perImage.max,
    price: formatCost(perImage),
  };
}

/** A model's own settings (extraSchema), as generate_image's options take them. */
function optionsOf(schema: NonNullable<ModelListItem["capabilities"]["extraSchema"]>) {
  return Object.fromEntries(
    Object.entries(schema.properties).map(([id, field]) => [
      id,
      {
        name: field.title,
        type: field.type,
        ...(field.type === "string" && field.enum && { values: field.enum }),
        ...(field.default !== undefined && { default: field.default }),
        ...(field.description && { about: field.description }),
      },
    ]),
  );
}
