import { t } from "@openfield/core";
import { FileCode2 } from "lucide-react";

/**
 * SVG pill (design 5tLc9NpJLx): on the image's top left corner, 12 in, when a layered SVG was made
 * with it. The overlay fill keeps it readable on any picture, in either theme.
 */
export function SvgPill() {
  return (
    <span className="absolute top-12 left-12 flex items-center gap-6 rounded-8 bg-overlay px-9 py-5 text-caption font-medium text-overlay-fg">
      <FileCode2 size={14} aria-hidden className="shrink-0" />
      {t("svg.pill")}
    </span>
  );
}
