import type { ProviderSettingsSchema, SettingValue } from "@openfield/core";

// Google's company settings (§6.13), shown in the Google settings modal before Openfield's Limits
// panel. Speed option labels are Google's own names; availability and prices per model come from
// each manifest's speeds, so they live in one place. Flex and Priority are gone: no Google image
// model offers them (pricing and model pages, 2026-12-09). The adapter still speaks both, and reads
// flexBusy, so bringing them back is a data change here and in models.ts.

export const GOOGLE_SETTINGS: ProviderSettingsSchema = {
  version: 1,
  panels: [
    {
      id: "speed",
      label: "Speed",
      description: "How quickly Google makes your images. Waiting longer costs less.",
      fields: [
        {
          id: "speed",
          kind: "select",
          role: "speed",
          label: "Speed",
          default: "standard",
          options: [
            {
              value: "standard",
              label: "Standard",
              description: "Images arrive in seconds. Works on every model.",
            },
            {
              value: "batch",
              label: "Batch",
              speed: "batch",
              description: "Half price. Ready within a day, often sooner.",
            },
          ],
        },
      ],
    },
  ],
};

export interface GoogleSettings {
  /** What to do when Google refuses Flex for capacity: wait it out, or send again at Standard. */
  flexBusy: "wait" | "standard";
}

/** What the adapter needs from ctx.settings. Anything missing or odd reads as its default. */
export function parseGoogleSettings(
  values: Readonly<Record<string, SettingValue>> | undefined,
): GoogleSettings {
  return { flexBusy: values?.flexBusy === "standard" ? "standard" : "wait" };
}
