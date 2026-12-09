# Gemini fixtures

**These are hand-made, not recorded.** Nobody on the project had a Google key when the adapter was written, so each file follows the shapes in Google's own documentation as of 2026-09-23:

- success and refusals: `GenerateContentResponse`, `Candidate.finishReason` and `PromptFeedback.blockReason` in the [generateContent reference](https://ai.google.dev/api/generate-content);
- errors: the standard `google.rpc.Status` body (`code`, `message`, `status`, `details[]` with `ErrorInfo`, `QuotaFailure`, `RetryInfo`) that the Gemini API returns for HTTP errors;
- the model list: `ListModelsResponse` in the [models reference](https://ai.google.dev/api/models).

Ids, token counts and messages are realistic but invented. The image in `generate-success.json` is a 12×16 PNG made by `src/testing/png.ts`.

Each file is one exchange:

```json
{ "request": { "method": "POST", "path": "/v1beta/models/<id>:generateContent" },
  "response": { "status": 200, "headers": { … }, "body": { … } } }
```

| File | What it plays back | Maps to |
|---|---|---|
| `generate-success.json` | One inline image | a saved asset |
| `blocked-prompt.json` | `promptFeedback.blockReason: PROHIBITED_CONTENT`, no candidates | `content_refused` |
| `refused-image-safety.json` | `finishReason: IMAGE_SAFETY`, no image | `content_refused` |
| `no-image.json` | `finishReason: NO_IMAGE` with a text reply | `content_refused` |
| `foreign-asset.json` | An image URL instead of inline data | `provider_error` (blocked host) |
| `bad-key.json` | 400 `INVALID_ARGUMENT`, reason `API_KEY_INVALID` (Gemini's bad-key answer is a 400, not a 401) | `auth_invalid` |
| `forbidden.json` | 403 `PERMISSION_DENIED` | `auth_forbidden` |
| `invalid-argument.json` | 400 `INVALID_ARGUMENT` with no field | `invalid_request` |
| `rate-limited.json` | 429 `RESOURCE_EXHAUSTED`, `RetryInfo.retryDelay: "12s"` | `rate_limited`, retry in 12 s |
| `no-billing.json` | 429 with a quota of 0 (these models have no free tier) | `billing_required` |
| `server-error.json` | 500 `INTERNAL` | `provider_unavailable` |
| `unavailable.json` | 503 `UNAVAILABLE` | `provider_unavailable` |
| `models-list.json` | `GET /v1beta/models` with image, text and embedding models | discovery |
| `flex-busy.json` | 503 `UNAVAILABLE` to a Flex request | `provider_unavailable`, `busy: true` when the setting says keep trying |
| `priority-standard.json` | A Priority request served at Standard: `usageMetadata.serviceTier: "standard"` | `speedUsed: "standard"` |
| `speed-rejected.json` | 400 `INVALID_ARGUMENT` naming `service_tier` | `unsupported_param` on `speed` |
| `batch-create.json` | `batchGenerateContent`: an Operation named `batches/…`, `BATCH_STATE_PENDING` | a `BatchHandle` |
| `batch-running.json` | `BATCH_STATE_RUNNING` with `batchStats` as int64 strings | `running`, counts |
| `batch-succeeded.json` | Two `inlinedResponses`, each with `metadata.key` | two saved images at Batch |
| `batch-partial.json` | One image, one item `error` (`google.rpc.Status` code 13) | one result, one `provider_unavailable` |
| `batch-expired.json` | `BATCH_STATE_EXPIRED`, no output | `timeout` for every image |
| `batch-cancelled.json` | `BATCH_STATE_CANCELLED` with the one image that finished first | one result, one `canceled` |
| `batch-list.json` | `GET /v1beta/batches` with two operations | `find()` by display name |

The speed and batch files follow the [generateContent reference](https://ai.google.dev/api/generate-content) (`serviceTier`, `UsageMetadata.serviceTier`) and the [Batch API reference](https://ai.google.dev/api/batch-mode) (`Operation`, `GenerateContentBatch`, `InlinedResponse`) as of 2026-09-23.

`nano-banana-3/` is different: those are **recorded** answers from live calls on 2026-12-09 (see `../README.md`, "Nano Banana 3 and 2.1"), with every image shrunk to 16 px, the SVG's embedded images swapped for a stub and thought signatures removed. The mask edit's answer is from a synthetic test image, never a library one. Their token counts are as Google billed them.

| File | Call | Shows |
|---|---|---|
| `nano-banana-3/generate.json` | 1K image, thinking medium | one JPEG, cost from usage |
| `nano-banana-3/transparent.json` | 1K, `background: TRANSPARENT` | an RGBA PNG |
| `nano-banana-3/layers.json` | 4 layers from an image, thinking high, PNG | four PNG parts, background first |
| `nano-banana-3/upscale.json` | `task: UPSCALE` 1K to 2K | 1 prompt token: the image sent isn't billed |
| `nano-banana-3/svg.json` | `task: SVG_LAYERING` | tool call parts, then the SVG, then its PNG preview |
| `nano-banana-3/mask-edit.json` | Paint area, BASE_IMAGE and MASK, 1152 × 1536 | billed at 2K, the base's size back |
| `nano-banana-3/sketch.json` | Sketch & point, numbered marks drawn on | marks left out of the result |
| `nano-banana-3/nb21-generate.json` | Nano Banana 2.1, 3:2, web and image search | 1264 × 848 JPEG |

**Replace them with recorded exchanges** the first time someone runs the live suite with a real key (`OPENFIELD_CONFORMANCE=live`). Remove the key and any auth headers before committing, and swap large images for small ones.
