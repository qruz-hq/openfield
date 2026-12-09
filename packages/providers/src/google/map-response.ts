import type { CostActual, LayerOpParams, NormalizedRequest, SpeedId, UpscaleOpParams } from "@openfield/core";
import { formatMoney, t } from "@openfield/core";
import {
  type CallContext,
  type GeneratedImage,
  type JobResult,
  ProviderError,
  type ProviderUsage,
} from "../types";
import { SPEED_FACTOR, TOKEN_RATES } from "./pricing";

// generateContent response to a JobResult. Images arrive inline as base64 in
// candidates[0].content.parts[].inlineData; we decode them and stream them straight to ctx.assets.
// Nano Banana 3 can also send several (a layer split), an SVG beside a PNG preview, and tool call
// parts (MEDIA_PROCESSING) on the way to an SVG, which carry nothing to keep.

interface ResponsePart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType?: string; data?: string };
  fileData?: { mimeType?: string; fileUri?: string };
  toolCall?: unknown;
  toolResponse?: unknown;
}

interface TokenDetail {
  modality?: string;
  tokenCount?: number;
}

export interface UsageMetadata {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  promptTokensDetails?: TokenDetail[];
  candidatesTokensDetails?: TokenDetail[];
  /** The speed Google served: "standard", "flex" or "priority". */
  serviceTier?: string;
}

export interface GeminiResponse {
  candidates?: {
    content?: { role?: string; parts?: ResponsePart[] };
    finishReason?: string;
    finishMessage?: string;
    index?: number;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: UsageMetadata;
  modelVersion?: string;
  responseId?: string;
}

export interface InlineOut {
  mimeType: string;
  data: string;
}

const SVG = "image/svg+xml";

/** Every final part with inline bytes, in order. Thought images are interim renders. */
function finalParts(body: unknown): ResponsePart[] {
  const parts = (body as GeminiResponse | undefined)?.candidates?.[0]?.content?.parts ?? [];
  const finals = parts.filter((p) => !p.thought);
  // Images only ever arrive inline here, so meta.assetHosts is empty and any URL is refused (§6.11).
  if (finals.some((p) => p.fileData?.fileUri)) {
    throw new ProviderError("provider_error", {
      message: "The response pointed at an image URL instead of inline data",
      userMessage: t("errors.imageBlocked"),
    });
  }
  return finals.filter((p) => p.inlineData?.data);
}

const asOut = (p: ResponsePart): InlineOut => ({
  mimeType: p.inlineData?.mimeType ?? "image/png",
  data: p.inlineData!.data!,
});

/**
 * Every final picture, in order (a layer split's, background first). Thinking can produce up to two
 * interim "thought" images before them, which are left out; so is an SVG, which isn't a picture.
 */
export function pickImages(body: unknown): InlineOut[] {
  return finalParts(body)
    .filter((p) => p.inlineData?.mimeType !== SVG)
    .map(asOut);
}

/** The final image: the guide says the last one is the final render. */
export function pickImage(body: unknown): InlineOut | undefined {
  return pickImages(body).at(-1);
}

/** The layered SVG Nano Banana 3 sends beside its PNG preview, when it sent one. */
export function pickSvg(body: unknown): InlineOut | undefined {
  const part = finalParts(body).find((p) => p.inlineData?.mimeType === SVG);
  return part && asOut(part);
}

/**
 * The speed Google says it served: usageMetadata.serviceTier, then the x-gemini-service-tier header
 * (documented for the Interactions API, so maybe absent here), then the speed asked for. Priority
 * over its limits is quietly served at Standard, so cost must follow this (§0.13).
 */
export function speedServed(body: unknown, headers: Headers | undefined, requested: SpeedId): SpeedId {
  const raw =
    (body as GeminiResponse | undefined)?.usageMetadata?.serviceTier ??
    headers?.get("x-gemini-service-tier") ??
    undefined;
  const tier = raw?.toLowerCase().replace(/^service_tier_/, "");
  if (tier === "standard" || tier === "flex" || tier === "priority") return tier;
  if (tier === "unspecified") return "standard";
  return requested;
}

/** Streams one image to the asset store. */
async function writeImage(ctx: CallContext, image: InlineOut) {
  // Copy out of Buffer's shared pool so the sink gets bytes it owns.
  const bytes = new Uint8Array(Buffer.from(image.data, "base64"));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return ctx.assets.write(stream, { mimeType: image.mimeType });
}

export interface ResultOptions {
  /** A layered SVG to keep beside the image. */
  svg?: InlineOut;
  /** An upscale's record, for the image's opParams. */
  upscale?: UpscaleOpParams;
  /** The calls' usage, when it isn't `body`'s alone (an upscale made in two steps). */
  usage?: UsageMetadata[];
  /** The model id whose token rates price the run, when Google bills it by token (TOKEN_RATES). */
  modelId?: string;
}

export async function toJobResult(
  body: GeminiResponse,
  image: InlineOut,
  req: Pick<NormalizedRequest, "batchIndex" | "seed">,
  ctx: CallContext,
  submittedAt: number,
  speedUsed?: SpeedId,
  opts: ResultOptions = {},
): Promise<JobResult> {
  const written = await writeImage(ctx, image);
  let svg: GeneratedImage["svg"];
  if (opts.svg) {
    if (!ctx.assets.writeFile) {
      throw new ProviderError("provider_error", { message: "An SVG can't be kept in this context" });
    }
    svg = await ctx.assets.writeFile(new Uint8Array(Buffer.from(opts.svg.data, "base64")), { mimeType: SVG });
  }
  const completedAt = ctx.now();
  return finish(
    body,
    [
      {
        assetId: written.assetId,
        index: req.batchIndex,
        width: written.width,
        height: written.height,
        mimeType: image.mimeType,
        bytes: written.bytes,
        ...(req.seed !== undefined && { seed: req.seed }),
        ...(svg && { svg }),
        ...(opts.upscale && { upscale: opts.upscale }),
      },
    ],
    ctx,
    { submittedAt, firstOutputAt: completedAt, completedAt },
    speedUsed,
    opts,
  );
}

/**
 * A layer split: the first image is the filled-in background (the stack's base), the rest its
 * layers bottom up, every one full-canvas. They're named here, since the model names none.
 */
export async function toLayersResult(
  body: GeminiResponse,
  images: InlineOut[],
  req: Pick<NormalizedRequest, "batchIndex">,
  ctx: CallContext,
  submittedAt: number,
  speedUsed: SpeedId,
  opts: ResultOptions = {},
): Promise<JobResult> {
  const out: GeneratedImage[] = [];
  let canvas: { width: number; height: number } | undefined;
  let firstOutputAt: number | undefined;
  for (const [i, image] of images.entries()) {
    const written = await writeImage(ctx, image);
    firstOutputAt ??= ctx.now();
    canvas ??= { width: written.width, height: written.height };
    const layer: LayerOpParams =
      i === 0
        ? {
            role: "base",
            zIndex: 0,
            canvas,
            name: t("layers.background"),
            description: t("layers.backgroundDescription"),
          }
        : {
            role: "layer",
            zIndex: i,
            canvas,
            // Full canvas: the model places each layer where it sits, never cropped.
            box: [0, 0, canvas.width, canvas.height],
            name: t("layers.layer", { n: i }),
          };
    out.push({
      assetId: written.assetId,
      // A layer has no job of its own: it's filed beside the base, which holds the job's index.
      index: req.batchIndex,
      width: written.width,
      height: written.height,
      mimeType: image.mimeType,
      bytes: written.bytes,
      layer,
    });
  }
  return finish(
    body,
    out,
    ctx,
    { submittedAt, firstOutputAt: firstOutputAt!, completedAt: ctx.now() },
    speedUsed,
    opts,
  );
}

function finish(
  body: GeminiResponse,
  images: GeneratedImage[],
  ctx: CallContext,
  timings: JobResult["timings"],
  speedUsed: SpeedId | undefined,
  opts: ResultOptions,
): JobResult {
  const metas = opts.usage ?? (body.usageMetadata ? [body.usageMetadata] : []);
  const usage = usageOf({ usageMetadata: sumUsage(metas) }, images.length);
  const cost = opts.modelId ? costOf(opts.modelId, metas, speedUsed ?? "standard") : undefined;
  return {
    images,
    ...(usage && { usage }),
    ...(cost && { cost }),
    providerRaw: ctx.log.scrub(withoutImageData(body)),
    timings,
    ...(speedUsed && { speedUsed }),
  };
}

const byModality = (list: TokenDetail[] | undefined, modality: string) =>
  list?.find((d) => d.modality === modality)?.tokenCount;

/** Several calls' usage as one, as if a single call had made it all. */
export function sumUsage(metas: readonly UsageMetadata[]): UsageMetadata | undefined {
  if (metas.length <= 1) return metas[0];
  const add = (key: keyof UsageMetadata) => {
    const values = metas.map((m) => m[key]).filter((v): v is number => typeof v === "number");
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  const details = (key: "promptTokensDetails" | "candidatesTokensDetails") => {
    const totals = new Map<string, number>();
    for (const m of metas)
      for (const d of m[key] ?? [])
        if (d.modality) totals.set(d.modality, (totals.get(d.modality) ?? 0) + (d.tokenCount ?? 0));
    return [...totals].map(([modality, tokenCount]) => ({ modality, tokenCount }));
  };
  const out: UsageMetadata = {};
  for (const key of [
    "promptTokenCount",
    "cachedContentTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
    "totalTokenCount",
  ] as const) {
    const value = add(key);
    if (value !== undefined) out[key] = value;
  }
  out.promptTokensDetails = details("promptTokensDetails");
  out.candidatesTokensDetails = details("candidatesTokensDetails");
  const tier = metas.at(-1)?.serviceTier;
  if (tier) out.serviceTier = tier;
  return out;
}

/**
 * What the calls cost by Google's own token counts, for a model billed by token rates
 * (TOKEN_RATES): input at the input rate, thinking and text out at the text rate, images out at
 * the image rate. Batch is half. Undefined when the model has no rates or nothing was reported.
 */
export function costOf(
  modelId: string,
  metas: readonly UsageMetadata[],
  speed: SpeedId,
): CostActual | undefined {
  const rates = TOKEN_RATES[modelId];
  if (!rates || !metas.length) return undefined;
  const factor = SPEED_FACTOR[speed];
  let usd = 0;
  for (const m of metas) {
    const image = byModality(m.candidatesTokensDetails, "IMAGE") ?? 0;
    const text = Math.max(0, (m.candidatesTokenCount ?? 0) - image) + (m.thoughtsTokenCount ?? 0);
    usd += ((m.promptTokenCount ?? 0) * rates.input + text * rates.text + image * rates.image) / 1e6;
  }
  const amount = Math.round(usd * factor * 1e6) / 1e6;
  return {
    currency: "USD",
    amount,
    confidence: "reconciled",
    basis: `${formatMoney(amount, "USD", true)} by Google's token counts`,
  };
}

export function usageOf(body: Pick<GeminiResponse, "usageMetadata">, images = 1): ProviderUsage | undefined {
  const meta = body.usageMetadata;
  if (!meta) return undefined;

  const usage: ProviderUsage = { imagesBilled: images };
  const fields: [keyof ProviderUsage, number | undefined][] = [
    ["inputTextTokens", byModality(meta.promptTokensDetails, "TEXT")],
    ["inputImageTokens", byModality(meta.promptTokensDetails, "IMAGE")],
    ["cachedInputTokens", meta.cachedContentTokenCount],
    ["outputImageTokens", byModality(meta.candidatesTokensDetails, "IMAGE")],
  ];
  for (const [key, value] of fields) if (typeof value === "number") Object.assign(usage, { [key]: value });

  // Thinking tokens are billed at the text rate; keep them for reconciliation (§6.9).
  const raw: Record<string, number> = {};
  for (const key of [
    "promptTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
    "totalTokenCount",
  ] as const) {
    const value = meta[key];
    if (typeof value === "number") raw[key] = value;
  }
  if (Object.keys(raw).length) usage.raw = raw;
  return usage;
}

/**
 * The response for the error log, with each image and thought signature swapped for its size (an
 * SVG's signatures alone run to megabytes).
 */
export function withoutImageData(body: GeminiResponse): GeminiResponse {
  return {
    ...body,
    ...(body.candidates && {
      candidates: body.candidates.map((c) => ({
        ...c,
        ...(c.content && {
          content: {
            ...c.content,
            parts: c.content.parts?.map((p) => {
              const out = { ...p };
              if (p.inlineData?.data)
                out.inlineData = {
                  ...p.inlineData,
                  data: `[${Math.floor((p.inlineData.data.length * 3) / 4)} bytes]`,
                };
              if (typeof p.thoughtSignature === "string")
                out.thoughtSignature = `[${p.thoughtSignature.length} characters]`;
              return out;
            }),
          },
        }),
      })),
    }),
  };
}
