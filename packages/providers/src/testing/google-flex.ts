import type { ModelManifest, PriceModel, ProviderSettingsSchema, SpeedOffer } from "@openfield/core";
import { createGoogleProvider } from "../google";
import { PRICES } from "../google/pricing";
import { GOOGLE_SETTINGS } from "../google/settings";
import type { Provider } from "../types/provider";

// Flex and Priority as Google offered them on Nano Banana Pro until December 2026 (pricing page,
// 2026-09-22). No Google image model has them now, but the adapter and the runner still handle
// both, so tests put them back on a copy of Pro to keep that path covered.

const PRO = "gemini-3-pro-image";
const pro = PRICES[PRO];

const priced = (factor: number, tiers: [string, number][]): PriceModel => ({
  ...pro,
  tiers: tiers.map(([tier, usd]) => ({ tier: tier as never, usd })),
  inputImage: { ...pro.inputImage, perMTok: pro.inputImage.perMTok * factor },
});

/** Flex: half of Standard, 1 to 15 minutes a call. */
export const PRO_FLEX: SpeedOffer = {
  id: "flex",
  price: priced(0.5, [
    ["1K", 0.067],
    ["2K", 0.067],
    ["4K", 0.12],
  ]),
  delivery: "sync",
  waitMs: { target: 60_000, max: 900_000 },
  requestTimeoutMs: 900_000,
};

/** Priority: 1.8x Standard, priced per token, so per image at 1,120 and 2,000 tokens. */
export const PRO_PRIORITY: SpeedOffer = {
  id: "priority",
  price: priced(1.8, [
    ["1K", 0.24192],
    ["2K", 0.24192],
    ["4K", 0.432],
  ]),
  delivery: "sync",
  waitMs: { target: 3_000, max: 120_000 },
};

/** Pro with Flex and Priority back; any other model as it is. */
export function withFlexAndPriority(manifest: ModelManifest): ModelManifest {
  if (manifest.modelId !== PRO) return manifest;
  return { ...manifest, speeds: [...(manifest.speeds ?? []), PRO_FLEX, PRO_PRIORITY] };
}

/** Google's settings with the Flex and Priority options and the "When it's busy" panel. */
export const GOOGLE_FLEX_SETTINGS: ProviderSettingsSchema = {
  ...GOOGLE_SETTINGS,
  panels: [
    ...GOOGLE_SETTINGS.panels.map((panel) => ({
      ...panel,
      fields: panel.fields.map((field) =>
        field.kind === "select" && field.role === "speed"
          ? {
              ...field,
              options: [
                ...field.options,
                {
                  value: "flex",
                  label: "Flex",
                  speed: "flex" as const,
                  description: "Half price. Takes 1 to 15 minutes, and Google may turn it down when busy.",
                },
                {
                  value: "priority",
                  label: "Priority",
                  speed: "priority" as const,
                  description: "About 80% more. Stays fast when Google is busy.",
                },
              ],
            }
          : field,
      ),
    })),
    {
      id: "flexBusy",
      label: "When it's busy",
      description: "Google can turn down a Flex run when it's busy. Pick what happens then.",
      fields: [
        {
          id: "flexBusy",
          kind: "select",
          label: "When Flex is busy",
          default: "wait",
          showWhen: [{ field: "speed", in: ["flex"] }],
          options: [
            {
              value: "wait",
              label: "Keep trying at Flex price",
              priceAt: "flex",
              description: "Openfield tries again until Google has room. It can take longer.",
            },
            {
              value: "standard",
              label: "Switch to Standard",
              priceAt: "standard",
              description: "Runs right away at the full price.",
            },
          ],
        },
      ],
    },
  ],
};

/** The Google adapter with Flex and Priority back on Pro, and the settings to pick them. */
export function createGoogleFlexProvider(): Provider {
  const base = createGoogleProvider();
  return {
    ...base,
    settings: GOOGLE_FLEX_SETTINGS,
    catalog: () => base.catalog().map(withFlexAndPriority),
    listModels: async (ctx) => (await base.listModels(ctx)).map(withFlexAndPriority),
    model(key, manifest) {
      const bound = manifest ?? base.catalog().find((m) => m.key === key);
      return base.model(key, bound && withFlexAndPriority(bound));
    },
  };
}
