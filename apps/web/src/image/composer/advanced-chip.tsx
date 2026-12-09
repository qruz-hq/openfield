import { type Capabilities, t } from "@openfield/core";
import {
  Badge,
  Button,
  Chip,
  cn,
  Divider,
  Field,
  GroupLabel,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Segmented,
  SegmentedItem,
  Select,
  SelectItem,
  Switch,
} from "@openfield/ui";
import { SlidersHorizontal } from "lucide-react";
import { Fragment } from "react";
import {
  type AdvancedField,
  advancedChanged,
  advancedFields,
  type FileType,
  pickFileType,
  type RequestChoices,
} from "./advanced";

// Chip / Setting / Advanced and its popover (design B9lPzakPdv, 9S2HYW3pUE): the model's own
// settings beyond the chips, as its manifest lists them, then Transparent background, and a footer
// with how many differ from the defaults and Reset all. Fields a layered SVG can't use stay shown,
// locked, with the reason.

export function AdvancedChip({
  caps,
  options,
  request,
  skip,
  onOption,
  onRequest,
  onReset,
}: {
  caps: Capabilities;
  /** The model's own fields as set (providerOptions). */
  options: Readonly<Record<string, unknown>> | undefined;
  request: RequestChoices | undefined;
  /** Fields shown elsewhere: a related set has the Images chip. */
  skip: readonly string[];
  onOption: (field: string, value: unknown) => void;
  onRequest: (request: RequestChoices) => void;
  onReset: () => void;
}) {
  const fields = advancedFields(caps, options, request, skip);
  if (!fields.length) return null;
  const changed = advancedChanged(caps, options, request, skip);
  const label = t("composer.chips.advanced.label");

  const pickFile = (value: FileType, field: string) => {
    const next = pickFileType(value, request ?? {});
    onOption(field, next.svg ? "svg" : "png");
    onRequest(next.request);
  };

  const control = (field: AdvancedField) => {
    switch (field.kind) {
      case "segmented":
        return (
          // Locked, the picked level still reads as picked, the whole control at 45% (9S2HYW3pUE).
          <Segmented
            value={field.value}
            readOnly={field.locked}
            onValueChange={(value) => onOption(field.id, value)}
            className={cn(field.locked && "opacity-45")}
          >
            {field.options.map((option) => (
              <SegmentedItem key={option.value} value={option.value}>
                {option.label}
              </SegmentedItem>
            ))}
          </Segmented>
        );
      case "select":
        return (
          <Select value={field.value} onValueChange={(value) => onOption(field.id, value)}>
            {field.options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </Select>
        );
      case "fileType":
        return (
          <Select value={field.value} onValueChange={(value) => pickFile(value as FileType, field.id)}>
            {field.options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </Select>
        );
      case "switch":
        return (
          <Switch
            checked={field.value}
            disabled={field.locked}
            onCheckedChange={(on) => onOption(field.id, on)}
          />
        );
      case "transparent":
        return (
          <Switch
            checked={field.value}
            disabled={field.locked}
            onCheckedChange={(on) => {
              // A transparent background comes back as a PNG.
              const { background: _was, ...rest } = request ?? {};
              onRequest(on ? { ...rest, background: "transparent", output: "png" } : rest);
            }}
          />
        );
    }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Chip
          icon={SlidersHorizontal}
          aria-label={
            changed
              ? t("composer.chips.value", {
                  label,
                  value: `${changed} ${t("composer.chips.advanced.changed")}`,
                })
              : label
          }
          value={
            // Label + count, 6 apart.
            <span className="inline-flex items-center gap-6">
              {label}
              {changed ? <Badge variant="count">{changed}</Badge> : null}
            </span>
          }
        />
      </PopoverTrigger>
      <PopoverContent side="top" className="w-380 overflow-y-auto">
        <GroupLabel className="px-10">{label}</GroupLabel>
        {fields.map((field, at) => {
          const inline = field.kind === "switch" || field.kind === "transparent";
          // Rules after a row of choices and before Transparent background, as drawn.
          const before = at > 0 && (fields[at - 1]?.kind === "segmented" || field.kind === "transparent");
          return (
            <Fragment key={field.id}>
              {before ? <Divider inset /> : null}
              <Field label={field.label} description={field.description} layout={inline ? "inline" : "stack"}>
                {control(field)}
              </Field>
            </Fragment>
          );
        })}
        <Divider inset />
        {/* Footer: how many differ, and Reset all. */}
        <div className="flex w-full items-center justify-between pt-4 pr-4 pl-10">
          <span className="flex items-center gap-4 text-caption text-text-tertiary">
            <span className="font-mono">{changed}</span>
            {t("composer.chips.advanced.changed")}
          </span>
          <Button variant="ghost" size="s" disabled={!changed} onClick={onReset}>
            {t("composer.chips.advanced.resetAll")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
