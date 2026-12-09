import type { Mark, MarkPoint } from "@openfield/core";
import type { MarkDrawing } from "../types";

// Marks for Gemini, which reads them off the picture: every mark, points and boxes too, is drawn
// onto the image it's on with its number in a badge beside it, and the prompt names each by that
// number with its note and material. A mark's colour only tells marks apart on screen, so it's
// never named: the model would paint the marked thing that colour. Pure, so tests snapshot it.

/** One ink for every mark, picked to stand out on most photos; the number tells them apart. */
export const MARK_INK = "#FF2D2D";
/** Line width of a drawn mark, as a share of the image's short side. */
export const MARK_LINE = 0.006;

const KIND_NAMES = {
  point: "a point",
  box: "a box",
  circle: "a circle",
  stroke: "a sketch",
  arrow: "an arrow",
} as const;

export interface MarkedPrompt {
  prompt: string;
  /** What to draw, by image number (1 is the first image sent). Empty when there are no marks. */
  drawings: Map<number, MarkDrawing[]>;
}

/**
 * The person's prompt, then one line per mark by number, then a line asking for the marks to go.
 * An edit sent with references says which image changes.
 */
export function promptWithMarks(
  prompt: string,
  marks: readonly Mark[] | undefined,
  opts: { editWithReferences?: boolean } = {},
): MarkedPrompt {
  const drawings = new Map<number, MarkDrawing[]>();
  if (!marks?.length) return { prompt, drawings };
  const onOthers = marks.some((m) => (m.image ?? 1) !== 1);
  const lines = marks.map((mark, i) => {
    const n = i + 1;
    const image = mark.image ?? 1;
    const list = drawings.get(image) ?? [];
    list.push({
      kind: mark.kind,
      points: pointsOf(mark),
      color: MARK_INK,
      width: MARK_LINE,
      label: String(n),
    });
    drawings.set(image, list);
    const where = onOthers
      ? `Mark ${n}, ${KIND_NAMES[mark.kind]} on Image ${image}`
      : `Mark ${n}, ${KIND_NAMES[mark.kind]}`;
    const what =
      mark.kind === "arrow"
        ? "Move or point things from its tail to its head."
        : mark.kind === "point"
          ? "Change what's at this spot."
          : "Change what's inside it.";
    const details = [
      mark.note && sentence(mark.note),
      mark.material && `Make it look like ${mark.material.replace(/[.\s]+$/, "")}.`,
    ].filter(Boolean);
    return `${where}: ${details.length ? details.join(" ") : what}`;
  });
  const text = [
    prompt.trim(),
    `Numbered marks are drawn on the image to show where:\n${lines.join("\n")}`,
    ...(opts.editWithReferences ? ["Change Image 1. The other images are references."] : []),
    "The marks and their numbers only show where. Leave every mark and number out of the result.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { prompt: text, drawings };
}

function pointsOf(mark: Mark): readonly MarkPoint[] {
  switch (mark.kind) {
    case "point":
      return [mark.at];
    case "stroke":
      return mark.points;
    default:
      return [mark.from, mark.to];
  }
}

const sentence = (text: string) => {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};
