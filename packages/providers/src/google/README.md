# Google (Nano Banana)

The Gemini API's native image models, shown under Google's own names.

| Name | Model id | Ratios | Sizes | Price per image |
|---|---|---|---|---|
| Nano Banana Pro | `gemini-3-pro-image` | auto + 10 | 1K, 2K, 4K | $0.134 (1K, 2K), $0.24 (4K) |
| Nano Banana 2 | `gemini-3.1-flash-image` | auto + 14 | 512, 1K, 2K, 4K | $0.045, $0.067, $0.101, $0.151 |
| Nano Banana 2 Lite | `gemini-3.1-flash-lite-image` | auto + 10 | 1K | $0.0336 |

Checked on 2026-09-23 against Google's [models](https://ai.google.dev/gemini-api/docs/models), [image generation](https://ai.google.dev/gemini-api/docs/image-generation) and [pricing](https://ai.google.dev/gemini-api/docs/pricing) pages and the [generateContent reference](https://ai.google.dev/api/generate-content). **Not yet run against the live API**: nobody had a key when this was written. Run `OPENFIELD_CONFORMANCE=live bun test packages/providers/conformance` with a key before relying on it, and record real fixtures.

## How it talks to Google

- **Generate and edit:** `POST https://generativelanguage.googleapis.com/v1beta/models/{id}:generateContent` with `generationConfig.responseModalities: ["IMAGE"]` and `generationConfig.imageConfig { aspectRatio, imageSize }`. The prompt is the first part, then the edit base, then references, each as `inlineData { mimeType, data }`.
- **Why generateContent:** Google's guides now show the newer Interactions API, but say generateContent "remains fully supported". It's stateless (Interactions keeps history unless you opt out), and it's what the PRD specifies. Interactions wouldn't make an image survive a restart either (see Restarts).
- **Auth:** the `x-goog-api-key` header, never the `?key=` query form.
- **Hosts:** `generativelanguage.googleapis.com` only. Images arrive inline, so `assetHosts` is empty and an image URL in a response is refused.
- **Check key:** `GET /v1beta/models`, which is free. It also feeds discovery.
- **Images per run:** one call per image (fan-out). `candidateCount` exists but isn't documented for image models.
- **Cancel:** there's no provider-side cancel for a sync call. Aborting stops waiting; Google may still bill the image. A Batch run cancels at Google (below).

## Speeds

Chosen only in the company's settings (`settings.ts`, the Speed panel), never in the composer: Standard or Batch. Prices are per output image, from the [pricing page](https://ai.google.dev/gemini-api/docs/pricing) (checked 2026-12-09). Every image model shows "Not available" in the free tier column, so billing is required at any speed.

| Model | Standard | Batch |
|---|---|---|
| Nano Banana Pro | $0.134 (1K, 2K), $0.24 (4K) | $0.067, $0.12 |
| Nano Banana 2 | $0.045, $0.067, $0.101, $0.151 | $0.022, $0.034, $0.050, $0.076 |
| Nano Banana 2 Lite | $0.0336 (1K) | $0.0168 |
| Nano Banana 3 | $0.0336, $0.0504, $0.1134, $0.3402 (1K to 8K) | half |
| Nano Banana 2.1 | $0.0336, $0.0504, $0.0756 (1K to 4K) | half |

- **Flex and Priority are gone.** As of 2026-12-09 the pricing page has no Flex or Priority tab for any Google image model, and every image model page says Flex and Priority are not supported, so no manifest offers them and the Speed setting lists neither. Nano Banana Pro offered both until then ($0.067 and $0.12 at Flex, $0.24192 and $0.432 at Priority). The adapter and the runner still handle both, tested with them put back on Pro (`src/testing/google-flex.ts`), so if Google brings them back it's a data change in `models.ts`, `pricing.ts` and `settings.ts`.
- **Batch on Pro and Nano Banana 2.** The pricing page shows no Batch tab for them, but their model pages say Batch is supported, so Batch stays.
- **On the wire:** `serviceTier: "flex" | "priority"` at the top level of the generateContent body, never inside `generationConfig`. Standard leaves it out. There is no `batch` value; Batch is its own endpoint.
- **Speed served:** read from `usageMetadata.serviceTier`, then the `x-gemini-service-tier` header, then the speed asked for. Priority over its limits is served and billed at Standard without an error, so cost follows what Google reports.
- **Flex busy:** Google answers 503, or a 429 without a `QuotaFailure`, and never moves Flex up to Standard itself. The "When Flex is busy" setting (`flexBusy`) decides: `wait` raises `provider_unavailable` with `busy: true`, which the runner waits out on its own schedule; `standard` sends once more without `serviceTier` in the same attempt and reports Standard. Adapters that offer Flex name this setting `flexBusy` with the values `wait` and `standard` (conformance 25). The setting is shown only while a model offers Flex, so not at the moment.
- **A rejected speed:** a 400 naming the service tier maps to `unsupported_param` on the `speed` field, with a reason that points at Google settings.
- **A speed the model lacks** never reaches Google: the settings resolve to Standard for that model before submit.

## Batch

`batch.ts`, on the same host and header, so nothing is added to `networkHosts`. One job set is one batch of N requests, each keyed by its job id.

| Action | Call |
|---|---|
| Submit | `POST /v1beta/models/{id}:batchGenerateContent`, `batch.displayName = "openfield-<jobSetId>"`, `batch.inputConfig.requests.requests[]` of `{request, metadata: {key: <jobId>}}`. Each request is built by the same `map-request.ts` as a sync call, without `serviceTier` |
| Poll | `GET /v1beta/batches/{id}`. State from `metadata.state` (`BATCH_STATE_*` or the SDK's `JOB_STATE_*`); results from `metadata.output`, else `response`, as `inlinedResponses.inlinedResponses[]`, or a `responsesFile` downloaded as JSONL |
| Cancel | `POST /v1beta/batches/{id}:cancel`, best effort; a batch that already finished is fine |
| Cleanup | `DELETE /v1beta/batches/{id}`, then `DELETE /v1beta/files/{id}` for uploads |
| Find | `GET /v1beta/batches`, paged, matching `metadata.displayName` |

- **Size:** an inline create must stay under 20 MB, and base64 references repeat in every request. Over about 19 MB, each distinct reference is uploaded once through the Files API (resumable upload on `/upload/v1beta/files`) and swapped for `fileData`; the uploads go on the handle for cleanup.
- **Harvest:** a terminal poll writes images only for the job ids asked for, and returns one item per job: its result, its own error (a `google.rpc.Status`, mapped like any HTTP error), or, when it has none, `timeout` for an expired batch and `canceled` for a canceled one.
- **Expiry:** the manifest's Batch `waitMs.max` (48 hours after creation), with no results.
- **The key:** a batch belongs to the key's project. A batch the current key can't read (403 or 404) comes back from `poll` as a plain `auth_forbidden`; the runner, which knows which key sent the run, decides what happens (§0.4). With a different key saved, Openfield keeps checking on the batch schedule until the deadline, then fails the run with "This run was sent with a different Google key." With the same key, the run fails at once with "Google can't find this run anymore."
- **Saving results:** an image that can't be saved on this computer comes back as that job's own error item, so the other images still land.
- **Uploads after a lost answer:** if the create call fails on the way, the batch may exist and use the uploads, so they're kept. A `find()` that hits takes them on for cleanup; a second `submit` (sent only after `find()` came back empty) deletes them first.

## Restarts

A Standard, Flex or Priority image **can't be picked up after the server stops**, so no model lists `resumableSpeeds` and the runner never stores their handles (§0.4, §6.3). `generateContent` returns the image inside the HTTP response, with no id to fetch it by later. What Openfield does instead: stopping the server waits for in-flight calls to finish (§0.12), and a call cut off by a crash or a forced stop runs again once at the next boot when "Run interrupted images again after a restart" is on, marked as maybe charged twice. **Batch is the only Google path that survives a restart**: the batch name is stored the moment the create call returns, and the watcher polls it at boot (`batch.ts`, `apps/server/src/runner/batches.ts`).

The Interactions API was the only candidate for a resumable path. A live probe with the owner's key on **2026-09-23/24** ruled it out:

- **Endpoints** (confirmed live): `POST /v1beta/interactions`, `GET /v1beta/interactions/{id}` (optional `stream=true&last_event_id=`), `POST /v1beta/interactions/{id}/cancel`, `DELETE /v1beta/interactions/{id}`, with the header `Api-Revision: 2026-05-20`. `GET /v1beta/interactions` answers 404 "Method not found": there's no list, so an orphaned id can't be found again.
- **Image requests** take `{model, input, response_format: {type: "image", mime_type: "image/jpeg", aspect_ratio, image_size}}`. Only `image/jpeg` is accepted, `delivery: "uri"` is refused ("Image delivery mode is not supported."), and `image_size` is `512`, `1K`, `2K` or `4K`, case-sensitive.
- **`background: true` is refused** with a 400, "Model '…' does not support background interactions.", for `gemini-3-pro-image`, `gemini-3.1-flash-image` and `gemini-3.1-flash-lite-image`. Background mode is the only mode in which Google keeps working after the client goes away. The background guide lists only text models and managed agents.
- **A streamed call is stored only if the client stays connected until it completes.** After a disconnect following `interaction.created`, `GET` by id stayed 404 for the 136 s it was polled (the connected twin finished about 4 s after `created`). The id also arrives together with the first output (26 to 69 s in on a queued call), not at acceptance; no event carries an event id; and `GET ?stream=true` answers 400 "Streaming retrieval of interactions is not supported for this model". Runs that end in an error are never stored.
- **Cancel** applies only to running background interactions. On a completed non-background one it answers 200 and changes nothing; on an id that was never stored, 404.
- **Speeds**: `service_tier` exists on Interactions (`flex`, `standard`, `priority`, plus an undocumented `deferred`), but the image model pages list Flex and Priority as not supported, and Batch exists only on `models/{model}:batchGenerateContent`. Stored interactions last 55 days on the paid tier and 1 day on the free tier.

The probe ran the storage and disconnect tests on free-tier text models (`gemini-3.5-flash-lite`, `gemini-3.5-flash`), because the key's project had an image quota of 0: no image was generated and nothing was billed. Those storage rules are per interaction, not per model, and image models refuse background mode before any of that applies.

If Google adds background support for an image model, that speed can move onto Interactions and into `resumableSpeeds`, with no runner change: POST with `background: true`, keep the returned `id` as the handle's `providerRef`, poll `GET /v1beta/interactions/{id}` until `status` is terminal, and read the image from `steps[type=model_output].content[type=image].data` (base64 JPEG). Map a 404 on that read to `notFoundError()`, and keep `DELETE` for cleanup.

## Nano Banana 3 and 2.1

`gemini-nano-banana-3` and `gemini-nano-banana-2.1` are listed after the three older models, so a first key still picks Nano Banana Pro as the default model. Both bill by token: input $1.50, text and thinking $7.50, image out $30 per 1M (1K 1,120 tokens, 2K 1,680, 4K 3,780, 8K 11,340; Nano Banana 2.1 draws 4K in 2,520, so $0.0756); Batch is half. A finished run is priced from `usageMetadata` (`costOf` in `map-response.ts`), so thinking and an SVG's text are paid as billed. Estimates add a thinking range by level from the runs below.

Both: up to 14 references, thinking `MINIMAL`, `MEDIUM` (default) or `HIGH`, Search the web, Search images (`googleSearch.searchTypes: {webSearch: {}, imageSearch: {}}`, the generateContent form of the docs' Interactions `search_types`; web alone stays the bare `googleSearch: {}`. Live, 2.1 took both types, and NB3 and NB2 parsed image search alone: an unknown type is refused by name). Grounding is billed apart from the image: 5,000 search requests a month free, shared across Gemini 3 and later models, then $14 per 1,000 (pricing page, 2026-12-09); estimates leave it out, Sketch & point. Nano Banana 3 only: Paint area with its own mask, transparent background, PNG or JPEG out, layers, upscale, "SVG with editable text" (`providerOptions.fileType: "svg"`) and 8K. Nano Banana 2 also gets Search images.

How each job is sent (all on `generateContent`, field names confirmed live):

- Paint area: the prompt, then the base and the mask as parts with `imageMetadata.referenceType` `BASE_IMAGE` and `MASK`, then any references. The mask is sent opaque black and white, white changing (`readMaskAsBlackAndWhite`). No size or aspect: the result keeps the base's size. Always PNG out. The base must be at most 2048 × 2048 pixels in all, at least 512 on the short side, within 8:1 and opaque; the server refuses anything else before a run (`capabilities.maskEdit`). Keep the rest of the image is off by default (`maskEdit.keepRest`): outside the mask the model leaves PNG pixels within ±1 past about 32 px from the edge.
- Sketch & point: every mark is drawn onto the image with its number in a badge (`marks.ts`, drawn by the server), and the prompt names each by number with its note and material, never its colour. Marks with a mask stay a whole-image edit.
- Layers: the prompt asks for exactly N full-canvas layers, the background first (`layersPrompt`), with thinking `HIGH`, PNG out and the background left to the model. N counts the background (`layers.countsBase`): 3 to 6, default 4. The model sometimes returns one more or one fewer.
- Upscale: `imageConfig.task: "UPSCALE"` and an `imageSize` of 2K, 4K or 8K, with the image alone (text or an aspect ratio is refused). 8K needs an image above the 1K tier (more than 2,048 patches of 32 px, or a long side of 4096); a smaller one goes to 2K first, in the same run, and both steps are billed.
- SVG: `task: "SVG_LAYERING"`, `responseModalities: ["TEXT", "IMAGE"]`, thinking `HIGH`, no tools or background. The answer holds tool call parts (`MEDIA_PROCESSING`), then the `image/svg+xml` part, then a PNG preview. The PNG is the library image; the SVG is stored beside it and only served as a download.
- Transparent: `imageConfig.background: "TRANSPARENT"`, which always answers a PNG.

Timeouts: 120 s per call, 600 s for layers, an SVG, an upscale and 4K or 8K on Nano Banana 3 (300 s for 2.1 at 4K), from `limits.heavyRequestTimeoutMs`.

Measured live on 2026-12-09 (Standard, prices worked out from the usage reported):

| Call | Time | Out | Usage | Cost |
|---|---|---|---|---|
| NB3 1K image, medium | 8.8 s | JPEG 1024 × 1024 | 1,120 image, 713 thinking | $0.0390 |
| NB3 1K transparent | 7.7 s | RGBA PNG 1024 × 1024 | 1,120 image, 534 thinking | $0.0376 |
| NB3 4 layers from a 1K image, high | 87.5 s | 4 PNGs 1024 × 1024, layer 0 opaque | 1,224 in, 4,480 image, 15,191 thinking | $0.2502 |
| NB3 upscale 1K to 2K | 12.9 s | JPEG 2048 × 2048 | 1 prompt token, 1,680 image | $0.0504 |
| NB3 SVG at 1K, high | 78.8 s | 2.7 MB SVG + PNG 1024 × 1024 | 2,240 image, about 2,900 text, 8,378 thinking | $0.1519 |
| NB3 Paint area, 1152 × 1536 base | about 16 s | PNG at the base's size | 2,240 in, 1,680 image (2K) | $0.0617 |
| NB3 Sketch & point, 1K | 13.3 s | PNG 864 × 1152 | 1,189 in, 1,120 image, 1,319 thinking | $0.0453 |
| NB 2.1 1K 3:2, medium, both searches | 19.2 s | JPEG 1264 × 848 | 1,120 image, 669 other text, 820 thinking | $0.0448 |

A 4-layer split costs about $0.25, not the $0.22 the design first showed: thinking alone was $0.114. An SVG is about $0.15, not $0.07. A Paint area edit bills at 1K for a base up to 1024 × 1024 and at 2K above, whatever tier was asked.

Not verified: 8K (never run live, $0.3402 an image), Batch for either model (priced at half, limited to generations and plain edits), the output sizes of 4K and 8K upscales (`upscaleSize` follows the model page's tables), thinking at minimal and high on a plain image, and where exactly the Paint area pixel limit sits between 4.19 and 5.76 MP. Google's docs say an upscale bills 1,120 tokens per image sent; live it billed 1. Nano Banana Pro, 2 and 2 Lite keep their Standard and Batch prices; Pro lost Flex and Priority ("Speeds" above).

## Verified

- The three model ids and their Nano Banana names (models page).
- Ratios and sizes per model, from the resolution tables. **Nano Banana Pro does not list 1:4, 4:1, 1:8 or 8:1**; the PRD had assumed it did. Nano Banana 2 Lite lists the standard ten and 1K only.
- `imageSize` values `512`, `1K`, `2K`, `4K` with an uppercase K; lowercase is rejected. The generateContent reference's `ImageConfig` lists `512`; the guide's "512px (0.5K)" is prose for the Interactions API. Leaving `aspectRatio` out makes the model follow the input image or make a square, which is our `auto`.
- `thinkingConfig.thinkingLevel` takes the `ThinkingLevel` enum names (`MINIMAL`, `HIGH`, …) on generateContent; the guides' lowercase `minimal` and `high` are the Interactions API's spelling. Both checked in the reference on 2026-09-23.
- Up to 14 reference images on all three.
- Every image carries a SynthID watermark, stated in `safety.notices`.
- Per-image prices at every speed on the pricing page. None of these models has a free tier.
- `serviceTier` on generateContent: a top-level field, lowercase values (generateContent reference and the JS SDK).
- The Batch API's paths, states and result shapes (batch reference and guide), and that all three image models support it.
- Thinking is always on. `thinkingLevel` (minimal or high) is documented for Nano Banana 2 and 2 Lite only; Google Search grounding for all but Lite. Both are Advanced fields.
- The finish and block reasons used for refusals (generateContent reference).

## Ambiguous or unverified

- **Output format.** The only documented image output type is JPEG (the reference's image `MimeType` enum lists `IMAGE_JPEG` alone), so the manifest says JPEG. Older models returned PNG. Bytes are stored exactly as returned either way.
- **`responseModalities: ["IMAGE"]` on its own.** The reference says the list must exactly match a combination the model supports, but doesn't list the combinations for these models. We send image only; if a live run rejects it, the fix is `["TEXT", "IMAGE"]` and dropping the text part.
- **Inline size limit.** One page caps a whole request at 20 MB, another at 100 MB. We cap each reference at 20 MB and let Google reject anything bigger (mapped to `payload_too_large`).
- **Seeds.** `generationConfig.seed` exists, but reproducible images aren't documented for these models, so the manifest declares no seed support.
- **Error bodies.** generateContent errors are standard `google.rpc.Status` bodies; Google's current error page only documents the Interactions API's snake_case codes. `mapError` reads both. A bad key on generateContent is a **400** with reason `API_KEY_INVALID`, not a 401.
- **Rate limits.** `Retry-After` isn't documented; `RetryInfo.retryDelay` in the body is. We read both, header first. A daily quota maps to `quota_exceeded`.
- **Billing off.** A 429 whose `QuotaFailure` names a `free_tier` metric with `quotaValue` `"0"` ("limit: 0") means billing is off for the key. It maps to `billing_required` with "Turn on billing for this key in Google AI Studio to make images." The shape comes from community reports, not Google's docs, so any quota of zero takes this path.
- **Busy and canceled billing.** Google doesn't say whether a refused Flex request, or a batch request finished before a cancel, is billed.
- **Inline batch results.** No documented cap on a `GET /v1beta/batches/{id}` response carrying several 4K images inline.
- **Key shapes.** Keys start with `AIza`, or `AQ.` for the auth keys AI Studio now makes by default. Google's docs don't state the `AQ.` prefix (community sources do), so the redaction nets match it with the same URL-safe alphabet as `AIza`. The bundle scan in `scripts/check-bundle.ts` also needs a digit after the prefix and a match that doesn't follow `.` or `$`, so minified code like `AQ.getBoundingClientRect` isn't flagged; keys configured on the machine are also scanned for verbatim, whatever their shape.
- **Latency.** `typicalLatencyMs` comes from the PRD's research, not from 10 measured runs yet.

## Left out

- **Nano Banana (`gemini-2.5-flash-image`):** Google shuts it down on October 2, 2026 and already limits it to existing users. Discovery lists it as not supported.
- Masks, upscale and background removal: not offered by these models. A masked edit runs as a whole-image edit, and Openfield puts back everything outside the mask afterwards, so pixels there stay the original's. The result is marked approximate (`whole_image`). With the `regionalFallback` setting off, a mask is refused instead.
- Multi-turn editing, and JSONL batch input files (Files API references cover big runs).

## Discovery

`GET /v1beta/models` doesn't say which models make images, so `recognise()` accepts only the five families, optionally followed by `-preview` and a `-MM-YYYY` snapshot date. A recognised new id borrows its family's capabilities and shows as, for example, "Nano Banana Pro (preview)", but only when the key doesn't also list the family's own id: otherwise the picker would show the same model twice. Everything else is listed in Settings as not supported.

## Fixtures

Hand-made from the documented shapes; see `__fixtures__/README.md`. The fake API is `src/testing/google.ts` (generateContent and model list), `google-batch.ts` (Batch and Files) and `google-common.ts`. In fake mode, prompt tags pick outcomes: `#fake:slow` holds a generateContent call open for about 30 seconds, long enough to stop or kill the server mid-call and see it finish or run again, `#fake:flex_busy` answers every other Flex call busy (with `Retry-After: 2`, so fake runs stay quick), `#fake:priority_standard` serves Priority at Standard, and a batch finishes in a few seconds unless tagged `#fake:batch_slow` (about 30 seconds, long enough to cancel or restart the server), `#fake:batch_partial`, `#fake:batch_expired` or `#fake:batch_failed`. A fake batch id carries its own plan, so it still answers after a server restart.
