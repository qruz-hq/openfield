import type { ModelManifest, PriceModel, SpeedOffer } from "@openfield/core";
import { EXTRAS, geminiCapabilities, RATIOS } from "./capabilities";
import { PRICES, SPEED_PRICES } from "./pricing";

// The static catalog, checked against ai.google.dev/gemini-api/docs/models on 2026-09-23, and for
// Nano Banana 3 and 2.1 against their model pages on 2026-12-09. Nano Banana (gemini-2.5-flash-image)
// is left out: Google limits it to existing users and shuts it down on March 15, 2027.

const CATALOGED = {
  providerId: "google",
  family: "Nano Banana",
  source: "static",
  fetchedAt: "2026-09-23",
} as const;

// Waits from Google's guides: Batch targets 24 hours and expires at 48; Flex targets 1 to 15
// minutes and asks clients to wait 10 minutes or more, so a Flex call gets 15.
const HOUR = 3_600_000;
const batch = (price: PriceModel): SpeedOffer => ({
  id: "batch",
  price,
  delivery: "async",
  waitMs: { target: 24 * HOUR, max: 48 * HOUR },
});
const flex = (price: PriceModel): SpeedOffer => ({
  id: "flex",
  price,
  delivery: "sync",
  waitMs: { target: 60_000, max: 900_000 },
  requestTimeoutMs: 900_000,
});
const priority = (price: PriceModel): SpeedOffer => ({
  id: "priority",
  price,
  delivery: "sync",
  waitMs: { target: 3_000, max: 120_000 },
});

/** A Batch offer for generations and plain edits only: the batch path maps nothing else. */
const batchFor = (price: PriceModel): SpeedOffer => ({ ...batch(price), ops: ["generate", "edit"] });

/** Layers, an SVG, an upscale to 8K in two steps, or an 8K image: minutes, not seconds (docs). */
const HEAVY_TIMEOUT_MS = 600_000;

// Nano Banana 3 and 2.1 come last, so a first key still picks Nano Banana Pro as the default model.
export const GOOGLE_MODELS: readonly ModelManifest[] = [
  {
    ...CATALOGED,
    key: "google:gemini-3-pro-image",
    modelId: "gemini-3-pro-image",
    displayName: "Nano Banana Pro",
    description: "Sharp text and complex scenes, up to 4K.",
    capabilities: geminiCapabilities({
      displayName: "Nano Banana Pro",
      ratios: RATIOS.pro,
      tiers: ["1K", "2K", "4K"],
      extraSchema: EXTRAS.pro,
    }),
    price: PRICES["gemini-3-pro-image"],
    // Flex and Priority follow the newer pricing page; the model page still says "Not supported"
    // (README.md). If Google rejects or ignores them, they come out of this list.
    speeds: [
      batch(SPEED_PRICES["gemini-3-pro-image"].batch),
      flex(SPEED_PRICES["gemini-3-pro-image"].flex),
      priority(SPEED_PRICES["gemini-3-pro-image"].priority),
    ],
    manifestVersion: "2",
  },
  {
    ...CATALOGED,
    key: "google:gemini-3.1-flash-image",
    modelId: "gemini-3.1-flash-image",
    displayName: "Nano Banana 2",
    description: "Fast and versatile, up to 4K.",
    capabilities: geminiCapabilities({
      displayName: "Nano Banana 2",
      ratios: RATIOS.flash,
      tiers: ["512", "1K", "2K", "4K"],
      extraSchema: EXTRAS.flash,
    }),
    price: PRICES["gemini-3.1-flash-image"],
    speeds: [batch(SPEED_PRICES["gemini-3.1-flash-image"].batch)],
    // 3: Search images.
    manifestVersion: "3",
  },
  {
    ...CATALOGED,
    key: "google:gemini-3.1-flash-lite-image",
    modelId: "gemini-3.1-flash-lite-image",
    displayName: "Nano Banana 2 Lite",
    description: "The fastest and cheapest. 1K only.",
    capabilities: geminiCapabilities({
      displayName: "Nano Banana 2 Lite",
      ratios: RATIOS.lite,
      tiers: ["1K"],
      extraSchema: EXTRAS.lite,
      // One size only, so the chip shows it disabled rather than offering a choice of one.
      unsupported: { resolution: { reason: "Nano Banana 2 Lite makes 1K images only." } },
    }),
    price: PRICES["gemini-3.1-flash-lite-image"],
    speeds: [batch(SPEED_PRICES["gemini-3.1-flash-lite-image"].batch)],
    manifestVersion: "2",
  },
  {
    ...CATALOGED,
    fetchedAt: "2026-12-09",
    key: "google:gemini-nano-banana-3",
    modelId: "gemini-nano-banana-3",
    displayName: "Nano Banana 3",
    description: "Layers, upscale, up to 8K",
    badges: ["new"],
    capabilities: geminiCapabilities({
      displayName: "Nano Banana 3",
      ratios: RATIOS.nb3,
      tiers: ["1K", "2K", "4K", "8K"],
      extraSchema: EXTRAS.nb3,
      nb3: true,
      heavyRequestTimeoutMs: HEAVY_TIMEOUT_MS,
    }),
    price: PRICES["gemini-nano-banana-3"],
    speeds: [batchFor(SPEED_PRICES["gemini-nano-banana-3"].batch)],
    manifestVersion: "1",
  },
  {
    ...CATALOGED,
    fetchedAt: "2026-12-09",
    key: "google:gemini-nano-banana-2.1",
    modelId: "gemini-nano-banana-2.1",
    displayName: "Nano Banana 2.1",
    description: "Fast, sharp text, up to 4K",
    badges: ["new"],
    capabilities: geminiCapabilities({
      displayName: "Nano Banana 2.1",
      ratios: RATIOS.nb21,
      tiers: ["1K", "2K", "4K"],
      extraSchema: EXTRAS.nb21,
      marks: true,
      heavyRequestTimeoutMs: 300_000,
    }),
    price: PRICES["gemini-nano-banana-2.1"],
    speeds: [batchFor(SPEED_PRICES["gemini-nano-banana-2.1"].batch)],
    manifestVersion: "1",
  },
];
