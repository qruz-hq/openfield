import { type MarkDrawing, ProviderError, type StoredAsset } from "@openfield/providers/server";
import { loadSharp } from "./sharp";

// Shapes drawn onto an image for one call, for a model that reads them off the picture (Seedream's
// sketch edits, and every mark on Gemini, each with its number in a badge). Points are fractions of
// the image as it's shown, so it's turned upright first. Nothing is saved: the drawn copy only goes
// to the company.

/** The drawings as an SVG the image's size, for sharp to lay over it. Pure, so tests read it. */
export function marksSvg(drawings: readonly MarkDrawing[], width: number, height: number): string {
  const short = Math.min(width, height);
  const px = (p: { x: number; y: number }) => [round(p.x * width), round(p.y * height)] as const;
  const shapes = drawings.map((d) => {
    const line = Math.max(2, round(d.width * short));
    const paint = `stroke="${d.color}" stroke-width="${line}" fill="none" stroke-linecap="round" stroke-linejoin="round"`;
    if (d.kind === "circle") {
      const [x1, y1] = px(d.points[0]!);
      const [x2, y2] = px(d.points[1] ?? d.points[0]!);
      const rx = Math.max(line, Math.abs(x2 - x1) / 2);
      const ry = Math.max(line, Math.abs(y2 - y1) / 2);
      const corner = {
        x: Math.min(d.points[0]!.x, d.points[1]?.x ?? 1),
        y: Math.min(d.points[0]!.y, d.points[1]?.y ?? 1),
      };
      return (
        `<ellipse cx="${(x1 + x2) / 2}" cy="${(y1 + y2) / 2}" rx="${rx}" ry="${ry}" ${paint}/>` +
        badge(d, corner)
      );
    }
    if (d.kind === "stroke") {
      const points = d.points.map((p) => px(p).join(",")).join(" ");
      return `<polyline points="${points}" ${paint}/>${badge(d, d.points[0]!)}`;
    }
    if (d.kind === "point") {
      const [x, y] = px(d.points[0]!);
      return (
        `<circle cx="${x}" cy="${y}" r="${line * 3}" ${paint}/>` +
        `<circle cx="${x}" cy="${y}" r="${line}" fill="${d.color}"/>` +
        badge(d, d.points[0]!, line * 4)
      );
    }
    if (d.kind === "box") {
      const [x1, y1] = px(d.points[0]!);
      const [x2, y2] = px(d.points[1] ?? d.points[0]!);
      const box = `<rect x="${Math.min(x1, x2)}" y="${Math.min(y1, y2)}" width="${Math.abs(x2 - x1)}" height="${Math.abs(y2 - y1)}" ${paint}/>`;
      return (
        box +
        badge(d, {
          x: Math.min(d.points[0]!.x, d.points[1]?.x ?? 1),
          y: Math.min(d.points[0]!.y, d.points[1]?.y ?? 1),
        })
      );
    }
    // An arrow: the shaft, then a filled head at the second point.
    const [x1, y1] = px(d.points[0]!);
    const [x2, y2] = px(d.points[1] ?? d.points[0]!);
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = line * 4;
    const wing = (side: number) =>
      [round(x2 - head * Math.cos(angle + side * 0.5)), round(y2 - head * Math.sin(angle + side * 0.5))].join(
        ",",
      );
    return (
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${paint}/>` +
      `<polygon points="${x2},${y2} ${wing(1)} ${wing(-1)}" fill="${d.color}" stroke="${d.color}" stroke-width="${line}" stroke-linejoin="round"/>` +
      badge(d, d.points[0]!)
    );
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shapes.join("")}</svg>`;

  /**
   * A mark's number in a filled circle, up and to the left of `at` (moved `offset` further), kept
   * inside the image. Empty when the mark has no number.
   */
  function badge(d: MarkDrawing, at: { x: number; y: number }, offset = 0): string {
    if (!d.label) return "";
    const r = Math.max(10, round(short * 0.028));
    const cx = Math.min(width - r - 1, Math.max(r + 1, at.x * width - r * 0.7 - offset));
    const cy = Math.min(height - r - 1, Math.max(r + 1, at.y * height - r * 0.7 - offset));
    return (
      `<circle cx="${round(cx)}" cy="${round(cy)}" r="${r}" fill="${d.color}" stroke="#FFFFFF" stroke-width="${round(r * 0.18)}"/>` +
      digitsPath(d.label, cx, cy, r)
    );
  }
}

// Digits as strokes on a seven-segment grid, so a badge never depends on the fonts a computer has.
const SEGMENTS: Record<string, [number, number, number, number]> = {
  a: [0, 0, 1, 0],
  b: [1, 0, 1, 1],
  c: [1, 1, 1, 2],
  d: [0, 2, 1, 2],
  e: [0, 1, 0, 2],
  f: [0, 0, 0, 1],
  g: [0, 1, 1, 1],
};
const DIGITS: Record<string, string> = {
  "0": "abcdef",
  "1": "bc",
  "2": "abged",
  "3": "abgcd",
  "4": "fgbc",
  "5": "afgcd",
  "6": "afgedc",
  "7": "abc",
  "8": "abcdefg",
  "9": "abcdfg",
};

/** White strokes spelling `label` (digits only), centred on (cx, cy) inside a badge of radius r. */
export function digitsPath(label: string, cx: number, cy: number, r: number): string {
  const digits = [...label].filter((c) => DIGITS[c]);
  if (!digits.length) return "";
  const h = r * 0.5; // half a digit's height: two cells of h each
  const w = digits.length > 1 ? r * 0.36 : r * 0.5;
  const gap = w * 0.6;
  const total = digits.length * w + (digits.length - 1) * gap;
  const left = cx - total / 2;
  const top = cy - h;
  const d = digits
    .flatMap((digit, i) =>
      [...DIGITS[digit]!].map((s) => {
        const [x1, y1, x2, y2] = SEGMENTS[s]!;
        const x = left + i * (w + gap);
        return `M${round(x + x1 * w)} ${round(top + y1 * h)}L${round(x + x2 * w)} ${round(top + y2 * h)}`;
      }),
    )
    .join("");
  return `<path d="${d}" stroke="#FFFFFF" stroke-width="${round(Math.max(1.5, r * 0.2))}" stroke-linecap="round" fill="none"/>`;
}

/**
 * The image, upright, with the shapes drawn on, in its own format (a JPEG stays a JPEG). With no
 * shapes it's only turned upright, and an image already upright comes back untouched.
 */
export async function drawMarks(source: StoredAsset, drawings: readonly MarkDrawing[]): Promise<StoredAsset> {
  const sharp = await loadSharp().catch((err: unknown) => {
    throw new ProviderError("provider_error", {
      message: "Couldn't load the image library to draw marks",
      cause: err,
    });
  });
  // Nothing to draw on an image already upright: it goes as it is, never re-encoded.
  if (!drawings.length) {
    const { orientation } = await sharp(source.bytes).metadata();
    if (orientation === undefined || orientation === 1) return source;
  }
  // Upright as a fast lossless PNG first, so a JPEG is only encoded once, at the end.
  const upright = await sharp(source.bytes)
    .rotate()
    .png({ compressionLevel: 0 })
    .toBuffer({ resolveWithObject: true });
  const { width, height } = upright.info;
  const drawn = sharp(upright.data).composite([{ input: Buffer.from(marksSvg(drawings, width, height)) }]);
  const jpeg = source.mimeType === "image/jpeg";
  const out = await (jpeg ? drawn.jpeg({ quality: 95 }) : drawn.png()).toBuffer({ resolveWithObject: true });
  return {
    assetId: source.assetId,
    mimeType: jpeg ? "image/jpeg" : "image/png",
    width: out.info.width,
    height: out.info.height,
    bytes: new Uint8Array(out.data),
  };
}

const round = (n: number) => Math.round(n * 10) / 10;
