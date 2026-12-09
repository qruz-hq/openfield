import {
  type JobHandle,
  type ModelManifest,
  type NormalizedRequest,
  type ResolutionTier,
  type SpeedId,
  speedName,
  t,
  upscaleStep,
} from "@openfield/core";
import {
  type CallContext,
  errorFromFetchFailure,
  type ImageModel,
  type JobResult,
  type JobUpdate,
  type Provider,
  ProviderError,
  redactError,
  UnknownModelError,
} from "../types";
import { googleBatch } from "./batch";
import { API_BASE, COMPANY } from "./capabilities";
import { discoverIds, manifestFor, mergeDiscovered, recognise, variantOf } from "./discovery";
import { isFlexBusy, mapError, retryAfterOf } from "./errors";
import { googleFetch } from "./http";
import { checkInput, readAsset, readInputs, toInline } from "./images";
import {
  DEFAULT_LAYERS,
  type GeminiRequest,
  type InlineImage,
  serviceTierFor,
  toGeminiRequest,
  toLayersRequest,
  toMaskEditRequest,
  toUpscaleRequest,
  wantsSvg,
} from "./map-request";
import {
  type GeminiResponse,
  pickImage,
  pickImages,
  pickSvg,
  speedServed,
  toJobResult,
  toLayersResult,
  type UsageMetadata,
} from "./map-response";
import { GOOGLE_MODELS } from "./models";
import { GOOGLE_SETTINGS, parseGoogleSettings } from "./settings";

export { mapError } from "./errors";

export function createGoogleProvider(): Provider {
  return {
    meta: {
      id: "google",
      displayName: COMPANY,
      docsUrl: "https://ai.google.dev/gemini-api/docs/image-generation",
      consoleUrl: "https://aistudio.google.com/apikey",
      networkHosts: ["generativelanguage.googleapis.com"],
      // Images come back inline, so there's nothing to download.
      assetHosts: [],
      stable: true,
    },
    credentials: {
      fields: [
        {
          name: "apiKey",
          label: "API key",
          secret: true,
          required: true,
          placeholder: t("settings.apiKeys.field.placeholder"),
          envVars: ["OPENFIELD_GOOGLE_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"],
        },
      ],
    },
    settings: GOOGLE_SETTINGS,

    validateCredentials(values) {
      return values.apiKey?.trim()
        ? []
        : [
            {
              level: "error",
              field: "apiKey",
              code: "required",
              message: t("settings.apiKeys.field.placeholder"),
            },
          ];
    },

    async verifyCredentials(ctx) {
      const ids = await discoverIds(ctx);
      return { ok: true, modelCount: mergeDiscovered(ids).filter((m) => ids.includes(m.modelId)).length };
    },

    catalog: () => GOOGLE_MODELS.map((m) => structuredClone(m)),
    listModels: async (ctx) => mergeDiscovered(await discoverIds(ctx)),
    discoverIds,
    recognise,
    variantOf,

    model(key, manifest) {
      const bound = manifest ?? manifestFor(key.slice("google:".length));
      if (!bound || bound.key !== key || bound.providerId !== "google") throw new UnknownModelError(key);
      return bindModel(bound);
    },
  };
}

function bindModel(manifest: ModelManifest): ImageModel {
  const offersBatch = manifest.speeds?.some((o) => o.id === "batch") ?? false;
  return {
    ...manifest,
    ...(offersBatch && { batch: googleBatch(manifest) }),

    // Gemini answers in one blocking call, so the handle already carries the result (§6.7). The image
    // comes back inside the response with no id to fetch it by later, so no speed is listed in
    // resumableSpeeds: a call cut off by a restart can only run again (§0.4). The Interactions API
    // can't resume image models either (README.md, "Restarts"). Batch runs resume from their row.
    async submit(req, ctx) {
      const caps = manifest.capabilities;
      const offered =
        req.op === "generate" ||
        req.op === "edit" ||
        (req.op === "inpaint" && caps.ops.inpaint) ||
        (req.op === "upscale" && caps.ops.upscale) ||
        (req.op === "decompose" && caps.ops.decomposeLayers);
      if (!offered) {
        throw new ProviderError("capability_unsupported", {
          message: `${manifest.displayName} can't ${req.op}`,
        });
      }
      if (ctx.speed === "batch") {
        throw new ProviderError("invalid_request", { message: "A Batch run goes through model.batch" });
      }
      if (ctx.signal.aborted) throw errorFromFetchFailure(ctx.signal.reason, ctx.signal);
      const submittedAt = ctx.now();
      const serviceTier = serviceTierFor(ctx.speed);

      // Nano Banana 3's own jobs: one call each, or two for an upscale that goes via 2K.
      if (req.op === "upscale") return handle(req, await upscale(manifest, req, ctx, submittedAt));
      if (req.op === "decompose") return handle(req, await decompose(manifest, req, ctx, submittedAt));

      let payload: GeminiRequest;
      if (req.op === "inpaint") {
        payload = toMaskEditRequest(manifest, req, await maskEditInputs(manifest, req, ctx), {
          ...(serviceTier && { serviceTier }),
        });
      } else {
        const inputs = await readInputs(manifest, req, ctx);
        payload = toGeminiRequest(manifest, req, inputs.images, {
          ...(serviceTier && { serviceTier }),
          prompt: inputs.prompt,
        });
      }
      ctx.log.debug("Gemini request", {
        model: manifest.modelId,
        op: req.op,
        imageConfig: payload.generationConfig.imageConfig,
        parts: payload.contents[0]?.parts.length,
        serviceTier,
      });

      let requested: SpeedId = ctx.speed;
      let sent = await generate(manifest, payload, ctx);
      if (!sent.res.ok && serviceTier === "flex" && isFlexBusy(sent.res, sent.body)) {
        // Google never moves a busy Flex request up to Standard itself; the person's setting decides.
        if (parseGoogleSettings(ctx.settings).flexBusy === "wait") {
          throw redactError(await busyError(sent.res, sent.body), ctx.log);
        }
        ctx.log.info("Flex is busy, sending again at Standard", { model: manifest.modelId });
        const { serviceTier: _, ...standard } = payload;
        requested = "standard";
        sent = await generate(manifest, standard, ctx);
      }
      const { res, body } = sent;
      if (!res.ok) throw redactError(speedAware(await mapError(res, body), requested), ctx.log);

      const image = pickImage(body);
      if (!image) throw redactError(await mapError(res, body), ctx.log);
      const svg = wantsSvg(manifest, req) ? pickSvg(body) : undefined;
      if (wantsSvg(manifest, req) && !svg) {
        throw redactError(
          new ProviderError("provider_error", {
            message: "No SVG came back with the image",
            userMessage: t("errors.svgMissing", { model: manifest.displayName }),
          }),
          ctx.log,
        );
      }
      const speedUsed = speedServed(body, res.headers, requested);
      const result = await toJobResult(body as GeminiResponse, image, req, ctx, submittedAt, speedUsed, {
        ...(svg && { svg }),
        modelId: manifest.modelId,
      });
      ctx.log.info("Gemini image saved", {
        model: manifest.modelId,
        ms: result.timings.completedAt - submittedAt,
        speed: speedUsed,
      });

      // No idempotency header: Gemini doesn't document one.
      return handle(req, result, (body as GeminiResponse).responseId);
    },

    async poll(handle: JobHandle): Promise<JobUpdate> {
      const result = handle.resume?.result as JobResult | undefined;
      if (result && Array.isArray(result.images)) return { state: "succeeded", result };
      // A blocking call that never returned has nothing to pick up. The runner never stores this
      // handle, because no Google speed is resumable, so this only guards against misuse.
      return {
        state: "failed",
        error: new ProviderError("provider_error", { message: "This run has no result to resume" }),
      };
    },
  };
}

/** The handle a blocking call answers with: it already carries the result (§6.7). */
function handle(req: NormalizedRequest, result: JobResult, responseId?: string): JobHandle {
  return {
    jobId: req.jobId,
    ...(responseId && { providerRef: responseId }),
    resume: { result },
    attempt: 0,
  };
}

/** One call at Standard (no Flex fallback: these jobs are Nano Banana 3's, which has no Flex offer). */
async function call(manifest: ModelManifest, payload: GeminiRequest, ctx: CallContext) {
  const { res, body } = await generate(manifest, payload, ctx);
  if (!res.ok) throw redactError(await mapError(res, body), ctx.log);
  return { res, body: body as GeminiResponse };
}

/**
 * The base, its mask in black and white (white changes, as Nano Banana 3 reads it), and any
 * references. The server checked the base and mask against capabilities.maskEdit before this.
 */
async function maskEditInputs(manifest: ModelManifest, req: NormalizedRequest, ctx: CallContext) {
  if (!req.base || !req.mask) {
    throw new ProviderError("invalid_request", {
      field: "mask",
      message: "A masked edit needs an image and a mask",
    });
  }
  if (!ctx.assets.readMaskAsBlackAndWhite) {
    throw new ProviderError("provider_error", {
      field: "mask",
      message: "A mask can't be read in this context",
    });
  }
  const base = checkInput(manifest, await readAsset(ctx, req.base.assetId, "base"), "base");
  const mask = await ctx.assets.readMaskAsBlackAndWhite(req.mask.assetId);
  const references: InlineImage[] = [];
  for (const ref of req.references ?? [])
    references.push(toInline(checkInput(manifest, await readAsset(ctx, ref.assetId))));
  return { base: toInline(base), mask: toInline(mask), references };
}

/**
 * Nano Banana 3's layer split: the background and the layers above it, in one call. The count asked
 * for includes the background (capabilities.layers.countsBase).
 */
async function decompose(
  manifest: ModelManifest,
  req: NormalizedRequest,
  ctx: CallContext,
  submittedAt: number,
): Promise<JobResult> {
  if (!req.base)
    throw new ProviderError("invalid_request", { field: "base", message: "Layers need an image" });
  const layers = manifest.capabilities.layers;
  const count = Math.min(
    layers?.maxLayers ?? DEFAULT_LAYERS,
    Math.max(layers?.choose?.min ?? 1, req.layers?.maxLayers ?? layers?.choose?.default ?? DEFAULT_LAYERS),
  );
  const image = checkInput(manifest, await readAsset(ctx, req.base.assetId, "base"), "base");
  const { res, body } = await call(manifest, toLayersRequest(req, toInline(image), count), ctx);
  const images = pickImages(body);
  // One image back is no split: it's the picture again, so it isn't kept as a stack of one.
  if (images.length < 2) {
    throw redactError(
      new ProviderError("provider_error", {
        message: `${images.length} layers came back`,
        userMessage: t("layers.failed"),
      }),
      ctx.log,
    );
  }
  const speedUsed = speedServed(body, res.headers, "standard");
  const result = await toLayersResult(body, images, req, ctx, submittedAt, speedUsed, {
    modelId: manifest.modelId,
  });
  ctx.log.info("Gemini layers saved", { model: manifest.modelId, layers: images.length, asked: count });
  return result;
}

/**
 * An upscale to the request's tier. A tier the image is too small for (8K needs a 2K-tier image) goes
 * via its step's tier first, as two calls of the same run, priced and recorded as such.
 */
async function upscale(
  manifest: ModelManifest,
  req: NormalizedRequest,
  ctx: CallContext,
  submittedAt: number,
): Promise<JobResult> {
  const rules = manifest.capabilities.upscale;
  if (!req.base || !rules)
    throw new ProviderError("invalid_request", { field: "base", message: "An upscale needs an image" });
  const tier = (req.resolution ?? rules.default) as ResolutionTier;
  if (!rules.tiers.includes(tier)) {
    throw new ProviderError("unsupported_param", {
      field: "resolution",
      message: `${manifest.displayName} can't upscale to ${tier}`,
    });
  }
  const source = checkInput(manifest, await readAsset(ctx, req.base.assetId, "base"), "base");
  const via = upscaleStep(rules, tier, source);
  let input = toInline(source);
  const usage: UsageMetadata[] = [];
  if (via) {
    const first = await call(manifest, toUpscaleRequest(input, via), ctx);
    const mid = pickImage(first.body);
    if (!mid) throw redactError(await mapError(first.res, first.body), ctx.log);
    if (first.body.usageMetadata) usage.push(first.body.usageMetadata);
    input = mid;
    ctx.log.info("Gemini upscale first step done", { model: manifest.modelId, via });
  }
  const { res, body } = await call(manifest, toUpscaleRequest(input, tier), ctx);
  const image = pickImage(body);
  if (!image) throw redactError(await mapError(res, body), ctx.log);
  if (body.usageMetadata) usage.push(body.usageMetadata);
  const speedUsed = speedServed(body, res.headers, "standard");
  return toJobResult(body, image, req, ctx, submittedAt, speedUsed, {
    usage,
    modelId: manifest.modelId,
    upscale: { to: tier, ...(via && { via }), from: { width: source.width, height: source.height } },
  });
}

async function generate(
  manifest: ModelManifest,
  payload: GeminiRequest,
  ctx: CallContext,
): Promise<{ res: Response; body: unknown }> {
  const url = `${API_BASE}/models/${encodeURIComponent(manifest.modelId)}:generateContent`;
  return googleFetch(ctx, url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/** Flex refused for capacity: the runner waits it out on its busy schedule, not the retry budget. */
async function busyError(res: Response, body: unknown): Promise<ProviderError> {
  const mapped = await mapError(res, body);
  const retryAfterMs = retryAfterOf(res, body);
  return new ProviderError("provider_unavailable", {
    busy: true,
    httpStatus: res.status,
    ...(mapped.providerCode && { providerCode: mapped.providerCode }),
    message: `Flex is busy: ${mapped.message}`,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });
}

/** A speed Google won't take for this model points at the setting, in its own words (§0.5). */
function speedAware(err: ProviderError, requested: SpeedId): ProviderError {
  if (err.field !== "speed") return err;
  return new ProviderError("unsupported_param", {
    field: "speed",
    ...(err.httpStatus !== undefined && { httpStatus: err.httpStatus }),
    ...(err.providerCode && { providerCode: err.providerCode }),
    message: err.message,
    userMessage: t("errors.speedNotOffered", {
      company: COMPANY,
      speed: speedName(GOOGLE_SETTINGS, requested),
    }),
    hint: { action: "open-settings", label: t("actions.openSettings") },
  });
}
