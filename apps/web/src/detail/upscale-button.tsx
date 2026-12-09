import { type ModelListItem, type PixelSize, t } from "@openfield/core";
import { Button, GroupLabel, Popover, PopoverContent, PopoverTrigger } from "@openfield/ui";
import { Maximize2, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { focusSelected, Listbox, Option } from "../lib/listbox";
import { choiceSubtitle, type UpscaleChoice, upscaleChoices } from "./upscale";

// Detail / Actions / Upscale and its popover (design 2qyvgfDQga): the sizes this image can go to,
// each with how big it comes out and its price, then a note and the button that runs it. Picking a
// row only chooses it; the button upscales.

export function UpscaleButton({
  model,
  image,
  onUpscale,
}: {
  /** The model that upscales (upscaleModel). */
  model: ModelListItem;
  image: PixelSize;
  onUpscale: (choice: UpscaleChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const choices = upscaleChoices(model, image);
  const fallback = model.capabilities.upscale?.default;
  const [picked, setPicked] = useState(fallback);
  if (!choices.length) return null;
  const chosen =
    choices.find((c) => c.tier === picked) ?? choices.find((c) => c.tier === fallback) ?? choices[0]!;
  const label = t("upscale.to");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="l" icon={Maximize2}>
          {t("upscale.title")}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-300" onOpenAutoFocus={focusSelected(list)}>
        <div ref={list} className="flex flex-col gap-2">
          <GroupLabel>{label}</GroupLabel>
          <Listbox label={label} className="flex flex-col gap-2">
            {choices.map((choice) => (
              <Option
                key={choice.tier}
                title={choice.tier}
                subtitle={choiceSubtitle(choice)}
                price={choice.price}
                selected={choice.tier === chosen.tier}
                onPick={() => setPicked(choice.tier)}
              />
            ))}
          </Listbox>
        </div>
        {/* Footer: a column 10 apart, inset 8 6 4 6. */}
        <div className="flex w-full flex-col gap-10 px-6 pt-8 pb-4">
          <p className="w-full text-caption leading-[1.45] text-text-tertiary">
            {t("upscale.note", { model: model.displayName })}
          </p>
          <Button
            icon={RefreshCw}
            price={chosen.price}
            onClick={() => {
              setOpen(false);
              onUpscale(chosen);
            }}
            className="w-full"
          >
            {t("upscale.action", { tier: chosen.tier })}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
