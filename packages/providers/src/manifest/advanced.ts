import { type Background, type Capabilities, type ExtraField, type OutputFormat, t } from "@openfield/core";

// Advanced settings, worked out from the model's manifest (§0.3): its extra fields (extraSchema)
// that a panel can draw, the file type, and a transparent background. Pure and browser-safe, so the
// composer's Advanced popover, a canvas Generate node and what each run sends read them the same way,
// and what it shows, what it counts as changed and what a run sends are unit tested together.
//
// File type is two wires: JPEG or PNG is the request's output format, while "SVG with editable
// text" is the model's own fileType field. A layered SVG is made in one plain turn, so while it's
// picked the model thinks at its highest level, searches nothing and draws no transparency: those
// fields show it, locked, and the run doesn't send them.

/** The extra field a layered SVG is asked for by ("svg"), on models that make one. */
export const FILE_TYPE_FIELD = "fileType";
const SVG = "svg";

/** What the person set in Advanced besides the model's own fields, by model. */
export interface RequestChoices {
  background?: Background;
  output?: OutputFormat;
}

export type FileType = OutputFormat | typeof SVG;

interface FieldBase {
  id: string;
  label: string;
  description: string | undefined;
  /** Shown as it is but can't be changed, with the reason as its description. */
  locked: boolean;
}

export type AdvancedField =
  | (FieldBase & { kind: "segmented"; value: string; options: { value: string; label: string }[] })
  | (FieldBase & { kind: "select"; value: string; options: { value: string; label: string }[] })
  | (FieldBase & { kind: "switch"; value: boolean })
  | (FieldBase & { kind: "fileType"; value: FileType; options: { value: FileType; label: string }[] })
  | (FieldBase & { kind: "transparent"; value: boolean });

/** Up to three choices sit side by side; more open a list. */
const SEGMENTED_MAX = 3;

/** A field's own value as its schema allows it, else its default. */
function fieldValue(field: ExtraField, options: Record<string, unknown>, id: string): unknown {
  const value = options[id];
  if (field.type === "string")
    return typeof value === "string" && (!field.enum || field.enum.includes(value)) ? value : field.default;
  if (field.type === "boolean") return typeof value === "boolean" ? value : (field.default ?? false);
  return value ?? field.default;
}

/** "minimal" reads "Minimal". Values are the model's own words, so only the first letter changes. */
const optionLabel = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

const fileTypeLabel = (value: FileType) => (value === SVG ? t("svg.option") : value.toUpperCase());

/**
 * The fields the popover draws, in the manifest's order, then Transparent background. Fields the
 * composer shows elsewhere (a related set, `skip`) and ones it has no control for (numbers, free
 * text) stay out.
 */
export function advancedFields(
  caps: Capabilities,
  options: Readonly<Record<string, unknown>> = {},
  request: RequestChoices = {},
  skip: readonly string[] = [],
): AdvancedField[] {
  const fields = caps.extraSchema?.properties ?? {};
  const file = fileTypeOf(caps, options, request);
  const svg = file === SVG;
  const transparent = transparentOf(caps, request) && !svg;
  const out: AdvancedField[] = [];
  for (const [id, field] of Object.entries(fields)) {
    if (skip.includes(id)) continue;
    const base = { id, label: field.title ?? optionLabel(id), description: field.description };
    if (id === FILE_TYPE_FIELD && field.type === "string" && field.enum?.includes(SVG)) {
      out.push({
        ...base,
        kind: "fileType",
        description: svg ? t("svg.layered") : field.description,
        locked: false,
        value: file ?? "png",
        options: fileTypes(caps, field).map((value) => ({ value, label: fileTypeLabel(value) })),
      });
      continue;
    }
    const value = fieldValue(field, options, id);
    if (field.type === "boolean") {
      out.push({
        ...base,
        kind: "switch",
        value: svg ? false : value === true,
        locked: svg,
        ...(svg && { description: t("composer.chips.advanced.notWithSvg") }),
      });
    } else if (field.type === "string" && field.enum?.length) {
      const choices = field.enum.map((v) => ({ value: v, label: optionLabel(v) }));
      // An SVG always thinks at the highest level (the adapter asks for it).
      const top = field.enum[field.enum.length - 1]!;
      const thinking = svg && id === "thinking";
      out.push({
        ...base,
        kind: field.enum.length <= SEGMENTED_MAX ? "segmented" : "select",
        value: thinking ? top : String(value ?? field.enum[0]),
        options: choices,
        locked: thinking,
        ...(thinking && {
          description: t("composer.chips.advanced.svgThinking", { level: optionLabel(top) }),
        }),
      });
    }
  }
  if (takesTransparency(caps)) {
    out.push({
      id: "background",
      kind: "transparent",
      label: t("composer.chips.advanced.transparent"),
      description: svg ? t("composer.chips.advanced.notWithSvg") : t("svg.transparentNote"),
      value: transparent,
      locked: svg,
    });
  }
  return out;
}

/** Whether the model draws a transparent background when asked (capabilities.background). */
const takesTransparency = (caps: Capabilities) =>
  caps.transparency && (caps.background?.values.includes("transparent") ?? false);

const transparentOf = (caps: Capabilities, request: RequestChoices) =>
  takesTransparency(caps) && request.background === "transparent";

/** The file types a model offers: its output formats, JPEG first, then a layered SVG. */
function fileTypes(caps: Capabilities, field: Extract<ExtraField, { type: "string" }>): FileType[] {
  const formats = (["jpeg", "png", "webp"] as const).filter((f) => caps.output.formats.includes(f));
  return [...formats, ...(field.enum?.includes(SVG) ? [SVG as FileType] : [])];
}

/** The file type picked, on a model with a File type field; else undefined. */
function fileTypeOf(
  caps: Capabilities,
  options: Readonly<Record<string, unknown>>,
  request: RequestChoices,
): FileType | undefined {
  const field = caps.extraSchema?.properties[FILE_TYPE_FIELD];
  if (field?.type !== "string" || !field.enum?.includes(SVG)) return undefined;
  if (options[FILE_TYPE_FIELD] === SVG) return SVG;
  // A transparent background always comes back as a PNG.
  if (transparentOf(caps, request)) return "png";
  const output = request.output;
  return output && caps.output.formats.includes(output) ? output : caps.output.default;
}

/** How many fields differ from the model's defaults: the count on the chip and in the footer. */
export function advancedChanged(
  caps: Capabilities,
  options: Readonly<Record<string, unknown>> = {},
  request: RequestChoices = {},
  skip: readonly string[] = [],
): number {
  const fields = caps.extraSchema?.properties ?? {};
  let changed = 0;
  for (const [id, field] of Object.entries(fields)) {
    if (skip.includes(id) || id === FILE_TYPE_FIELD) continue;
    if (!(id in options)) continue;
    const value = fieldValue(field, options, id);
    if (value !== (field.type === "boolean" ? (field.default ?? false) : field.default)) changed++;
  }
  const file = fileTypeOf(caps, options, request);
  if (file !== undefined && file !== caps.output.default) changed++;
  if (transparentOf(caps, request) && file !== SVG) changed++;
  return changed;
}

/**
 * What a run sends for these choices: the model's own fields as set (an SVG drops the ones it
 * can't use), the background and the output format. Values left at their defaults stay out.
 */
export function advancedRequest(
  caps: Capabilities,
  options: Readonly<Record<string, unknown>> = {},
  request: RequestChoices = {},
  skip: readonly string[] = [],
): { providerOptions: Record<string, unknown>; background?: Background; output?: { format: OutputFormat } } {
  const fields = caps.extraSchema?.properties ?? {};
  const svg = fileTypeOf(caps, options, request) === SVG;
  const providerOptions: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(options)) {
    const field = fields[id];
    if (!field || skip.includes(id)) continue;
    if (id === FILE_TYPE_FIELD) {
      if (svg) providerOptions[id] = SVG;
      continue;
    }
    // A layered SVG is one plain turn: no search, and it always thinks hard (the adapter says so).
    if (svg && (field.type === "boolean" || id === "thinking")) continue;
    providerOptions[id] = value;
  }
  if (svg) return { providerOptions };
  const transparent = transparentOf(caps, request);
  const file = fileTypeOf(caps, options, request);
  const output =
    !transparent &&
    request.output &&
    caps.output.formats.includes(request.output) &&
    request.output !== caps.output.default
      ? request.output
      : file === "png" && caps.output.default !== "png"
        ? "png"
        : undefined;
  return {
    providerOptions,
    ...(transparent && { background: "transparent" as const }),
    ...(output && { output: { format: output } }),
  };
}

/**
 * Picking a file type: an SVG sets the model's field; JPEG or PNG clears it and sets the format.
 * JPEG can't keep a transparent background, so it turns that off.
 */
export function pickFileType(
  value: FileType,
  request: RequestChoices,
): { svg: boolean; request: RequestChoices } {
  if (value === SVG) return { svg: true, request };
  const { background, ...rest } = request;
  const keeps = background && (value === "png" || background !== "transparent");
  return { svg: false, request: { ...rest, output: value, ...(keeps && { background }) } };
}
