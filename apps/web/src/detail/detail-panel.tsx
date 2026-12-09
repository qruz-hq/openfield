import {
  type Asset,
  type AssetListItem,
  assetThumbUrl,
  compareFolders,
  type Folder,
  formatDateTime,
  libraryHref,
  type ModelListItem,
  type SpeedId,
  t,
  type VideoRequest,
} from "@openfield/core";
import {
  Button,
  cn,
  IconButton,
  KeyValueList,
  KeyValueRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  MiniChip,
  ModalClose,
  ProviderLogo,
  SectionLabel,
  Surface,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
} from "@openfield/ui";
import {
  Brush,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Ellipsis,
  FileCode2,
  Folder as FolderIcon,
  FolderInput,
  Heart,
  Image as ImageIcon,
  Info,
  Pencil,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useAuthedImage } from "../api/hooks/images";
import { useSpeedName } from "../api/hooks/provider-settings";
import { AddToFolderPopover } from "../assets/add-to-folder";
import { logoFor } from "../lib/provider";
import { MaskThumb } from "./edit/mask-thumb";
import { titleOf } from "./format";
import type { EditedFrom } from "./lineage";
import type { DetailTab } from "./use-detail";

// Detail / Panel / Assets and / Trash (design sb8P2, JSKpv): header, PROMPT, DETAILS, a spacer,
// then the footer at the bottom. An image in the library also gets the Info and Edit tabs under the
// header (design oH7EH35br4, Detail / Tabs / Info / Two tabs); History waits for its own work. An
// edited image shows EDITED FROM in PROMPT's place (design Ma9PL8X7rV, Detail / Panel / Info / Edited).

export interface DetailActions {
  /** Recreate's estimate, "~$0.04", when the price is known. */
  recreatePrice?: string | undefined;
  /** The model can't repeat an image exactly, so Recreate's tooltip says results change. */
  recreateInexact: boolean;
  /** Recreate and Reuse need the run that made it; uploads have none. */
  canReplay: boolean;
  recreating: boolean;
  favourite: boolean;
  restoring: boolean;
  onRecreate: () => void;
  /** Opens the Edit tab. Left out for what can't be edited (a video). */
  onEdit?: (() => void) | undefined;
  onReuse: () => void;
  /** Left out for a video: it can't go on the clipboard the way an image can. */
  onCopyImage?: () => void;
  onDownload: () => void;
  onFavourite: () => void;
  onDelete: () => void;
  onRestore: () => void;
  onDeleteForGood: () => void;
  /** Upscale, beside Edit, on an image a model with a key can make bigger (design 2qyvgfDQga). */
  upscale?: ReactNode;
  /** No Recreate: an upscaled image is made again from its own source (design KVEjVLrYwK). */
  noRecreate?: boolean;
  /** Download SVG, on an image made with a layered SVG beside it (design 5tLc9NpJLx). */
  onDownloadSvg?: (() => void) | undefined;
}

/** The Speed row's inputs: the speed it ran at and the one the company's settings asked for. */
export interface RunSpeedInfo {
  speed: SpeedId;
  requested?: SpeedId | undefined;
}

interface DetailPanelProps {
  id: string;
  /** What the Details rows read. The list's copy until the details arrive. */
  asset: Pick<AssetListItem, "kind" | "providerId" | "modelId" | "width" | "height" | "createdAt">;
  title: string;
  caption: string;
  /** The prompt as written. */
  prompt: string;
  /** Undefined until the details load. */
  references: readonly Asset[] | undefined;
  folders: readonly Folder[] | undefined;
  /** Null when it wasn't made by a run here, or the details haven't loaded. */
  speed: RunSpeedInfo | null;
  models: readonly ModelListItem[] | undefined;
  /** A video's own settings, for its Length row. Undefined for an image. */
  video?: VideoRequest | undefined;
  /** "$0.58", the run's cost, for a video's Cost row. */
  cost?: string | undefined;
  trashed: boolean;
  /** The details couldn't load; the header and prompt still show from the list. */
  loadFailed: boolean;
  onRetry: () => void;
  onOpenReference: (asset: Asset) => void;
  actions: DetailActions;
  /** Out of sight while the image is expanded, keeping its state for when it comes back. */
  hidden?: boolean;
  /**
   * An edited image's original, mask and references, shown in place of Prompt. onEditAgain opens
   * the original on Edit with the same mask; left out where that can't happen (the Trash).
   */
  editedFrom?:
    | { from: EditedFrom; onEditAgain?: (() => void) | undefined; marked?: boolean | undefined }
    | undefined;
  /**
   * The Info and Edit tabs, and what Edit shows. Left out for what can't be edited here (a video,
   * an image in the trash), which keeps the panel as it was, with no tabs.
   */
  tabs?:
    | { tab: DetailTab; onTabChange: (tab: DetailTab) => void; edit: ReactNode; layers?: ReactNode }
    | undefined;
  /** LAYERS, after Prompt, on an image that was split into layers. */
  layersSection?: ReactNode;
  /**
   * One layer of a split (design lyJVqwC6sG): LAYERS FROM in Prompt's place, Details down to Model,
   * Size and Cost, and the layer's own footer.
   */
  layer?: { from: ReactNode; format: string; cost?: string; onUseAsReference: () => void } | undefined;
  /** A line above the blocks about what this image is: an SVG copy, or where an upscale came from. */
  note?: string | undefined;
  /** An upscaled image: no Prompt, "Made with" in Model's place, and its tier beside its size. */
  upscaled?: { madeWith: string; tier: string } | undefined;
  /** "PNG + SVG (2.7 MB)": the files it has, when there's more than one. */
  files?: string | undefined;
}

export function DetailPanel({
  id,
  asset,
  title,
  caption,
  prompt,
  references,
  folders,
  speed,
  models,
  video,
  cost,
  trashed,
  loadFailed,
  onRetry,
  onOpenReference,
  actions,
  hidden = false,
  editedFrom,
  tabs,
  layersSection,
  layer,
  note,
  upscaled,
  files,
}: DetailPanelProps) {
  // A photo uploaded as it is has no words to show (design epAPf9QTJL): Details says where it came from.
  const uploadedOnly = asset.kind === "uploaded" && !prompt.trim();
  const header = (
    // Detail / Panel header
    <div className="flex w-full shrink-0 items-center justify-between gap-12">
      <div className="flex min-w-0 flex-col gap-2">
        <span className="truncate text-body-strong text-text-primary">{title}</span>
        <span className="truncate text-caption text-text-tertiary">{caption}</span>
      </div>
      <ModalClose asChild>
        <IconButton variant="round" size={30} icon={X} label={t("assets.detail.close")} />
      </ModalClose>
    </div>
  );
  const info = (
    <>
      {/* The blocks scroll when an open prompt is long, so the footer stays put. */}
      <div className="flex min-h-0 w-full flex-1 flex-col gap-12 overflow-y-auto">
        {note ? <InfoNote text={note} /> : null}
        {layer ? (
          layer.from
        ) : upscaled ? null : editedFrom ? (
          <EditedFromSection
            id={id}
            from={editedFrom.from}
            prompt={prompt}
            models={models}
            onOpen={onOpenReference}
            onEditAgain={editedFrom.onEditAgain}
            marked={editedFrom.marked ?? false}
          />
        ) : uploadedOnly ? null : (
          <PromptSection
            key={id}
            prompt={prompt}
            references={references ?? []}
            onOpenReference={onOpenReference}
          />
        )}
        {layersSection}
        <DetailsSection
          asset={asset}
          folders={layer ? undefined : folders}
          speed={layer ? null : speed}
          models={models}
          video={video}
          cost={layer ? layer.cost : cost}
          format={layer?.format}
          upscaled={upscaled}
          files={files}
        />
        {loadFailed ? (
          <div className="flex w-full items-center justify-between gap-8 px-12">
            <span className="text-small text-text-secondary">{t("assets.detail.loadFailed")}</span>
            <Button variant="ghost" size="s" onClick={onRetry}>
              {t("actions.tryAgain")}
            </Button>
          </div>
        ) : null}
      </div>
      {trashed ? (
        <TrashActions actions={actions} />
      ) : layer ? (
        <LayerActions id={id} actions={actions} onUseAsReference={layer.onUseAsReference} />
      ) : (
        <LibraryActions id={id} uploaded={asset.kind === "uploaded"} actions={actions} />
      )}
    </>
  );
  const panelClass = "absolute top-8 right-8 bottom-8 mac-window:top-36 other-window:top-52";

  if (!tabs) {
    return (
      <Surface variant="panel" hidden={hidden} className={panelClass}>
        {header}
        {info}
      </Surface>
    );
  }
  // Each tab's body fills the rest of the panel's column, as the blocks after the tabs would.
  const body = "flex min-h-0 w-full flex-1 flex-col gap-12 focus-visible:outline-none";
  return (
    <Tabs asChild value={tabs.tab} onValueChange={(value) => tabs.onTabChange(value as DetailTab)}>
      <Surface variant="panel" hidden={hidden} className={panelClass}>
        {header}
        {/* Detail / Tabs / Info and / Edit, Two tabs */}
        <TabsList variant="segmented" className="shrink-0">
          <TabsTrigger value="info">{t("assets.detail.tabs.info")}</TabsTrigger>
          <TabsTrigger value="edit">{t("assets.detail.tabs.edit")}</TabsTrigger>
          {tabs.layers ? <TabsTrigger value="layers">{t("assets.detail.tabs.layers")}</TabsTrigger> : null}
        </TabsList>
        {/* Not tab stops of their own: Tab goes from the tabs straight to the first control. */}
        <TabsContent value="info" tabIndex={-1} className={body}>
          {info}
        </TabsContent>
        {/* Edit's settings scroll when the window is too short for them, footer and all. */}
        <TabsContent value="edit" tabIndex={-1} className={cn(body, "overflow-y-auto")}>
          {tabs.edit}
        </TabsContent>
        {tabs.layers ? (
          <TabsContent value="layers" tabIndex={-1} className={cn(body, "overflow-y-auto")}>
            {tabs.layers}
          </TabsContent>
        ) : null}
      </Surface>
    </Tabs>
  );
}

/**
 * Detail / Note (design 5tLc9NpJLx, KVEjVLrYwK): an info icon and a line about what this image is,
 * above the blocks. Long lines wrap, so it's at least 40 high rather than exactly.
 */
function InfoNote({ text }: { text: string }) {
  return (
    <div className="flex min-h-40 w-full shrink-0 items-center gap-10 rounded-10 bg-elevated px-16 py-10 inset-ring inset-ring-border">
      <Info size={16} aria-hidden className="shrink-0 text-text-secondary" />
      <p className="min-w-0 flex-1 text-small text-text-primary">{text}</p>
    </div>
  );
}

// PROMPT (design O0zG8)

const COPIED_MS = 1200;

/** Chip / Mini with Copy: puts the prompt on the clipboard, then says Copied for a moment. */
export function CopyChip({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => undefined,
    );
  return (
    <MiniChip
      icon={Copy}
      label={copied ? t("assets.detail.copied") : t("assets.detail.copy")}
      onClick={copy}
    />
  );
}

function PromptSection({
  prompt,
  references,
  onOpenReference,
}: {
  prompt: string;
  references: readonly Asset[];
  onOpenReference: (asset: Asset) => void;
}) {
  const [open, setOpen] = useState(false);
  const [clamped, setClamped] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  const hasPrompt = prompt.trim().length > 0;

  // See all shows only when six lines don't hold the prompt.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure again when the prompt changes.
  useLayoutEffect(() => {
    const el = text.current;
    if (!el || open) return;
    setClamped(el.scrollHeight > el.clientHeight + 1);
  }, [prompt, open]);

  return (
    <Surface variant="block" className="w-full shrink-0">
      <div className="flex w-full items-center justify-between">
        <SectionLabel>{t("assets.detail.prompt")}</SectionLabel>
        {hasPrompt ? <CopyChip text={prompt} /> : null}
      </div>
      {references.length ? (
        // One row, as in the design; more than fit scroll sideways (§4.3).
        <div className="flex w-full gap-6 overflow-x-auto">
          {references.map((ref, index) => (
            <ReferenceThumb
              key={ref.id}
              asset={ref}
              primary={index === 0}
              label={t("assets.detail.reference", { index: index + 1 })}
              onOpen={() => onOpenReference(ref)}
            />
          ))}
        </div>
      ) : null}
      <p
        ref={text}
        className={cn(
          "w-full whitespace-pre-wrap break-words text-small leading-[1.45]",
          hasPrompt ? "text-text-primary" : "text-text-tertiary",
          !open && "line-clamp-6",
        )}
      >
        {hasPrompt ? prompt : t("assets.detail.noPrompt")}
      </p>
      {clamped || open ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex w-fit cursor-pointer items-center gap-4 text-caption font-medium text-text-secondary hover:text-text-primary"
        >
          {open ? t("assets.detail.hide") : t("assets.detail.seeAll")}
          {open ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
        </button>
      ) : null}
    </Surface>
  );
}

/**
 * Detail / Reference thumb / Primary and / Default: 54px, radius 8, the first ringed in accent.
 * Without `onOpen` it's only a picture, for a row that has its own Open.
 */
export function ReferenceThumb({
  asset,
  primary,
  label,
  onOpen,
}: {
  asset: Asset;
  primary: boolean;
  label?: string;
  onOpen?: () => void;
}) {
  const image = useAuthedImage(assetThumbUrl(asset.id, { h: 200 }));
  const inner = (
    <>
      {image.status === "ready" ? (
        <img src={image.src} alt="" draggable={false} className="size-full object-cover" />
      ) : null}
      {/* The stroke sits inside, over the image, as in the design. */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 rounded-8 inset-ring",
          primary ? "inset-ring-2 inset-ring-accent" : "inset-ring-border",
        )}
      />
    </>
  );
  const box = "relative size-54 shrink-0 overflow-hidden rounded-8 bg-elevated-2";
  if (!onOpen)
    return (
      <div aria-hidden className={box}>
        {inner}
      </div>
    );
  return (
    <button type="button" aria-label={label} onClick={onOpen} className={cn(box, "cursor-pointer")}>
      {inner}
    </button>
  );
}

// EDITED FROM (design Detail / Section / Edited from, and its Whole image, Rest not kept and Not
// kept exactly variants, which only change the Mask row's second line)

function EditedFromSection({
  id,
  from,
  prompt,
  models,
  onOpen,
  onEditAgain,
  marked,
}: {
  /** The edited image, under its mask when the original has gone. */
  id: string;
  from: EditedFrom;
  prompt: string;
  models: readonly ModelListItem[] | undefined;
  onOpen: (asset: Asset) => void;
  onEditAgain: (() => void) | undefined;
  /** Made in Sketch & point: editing again puts the marks back. */
  marked: boolean;
}) {
  const { original, mask, maskNote, references } = from;
  const first = references[0];
  const hasPrompt = prompt.trim().length > 0;
  const modelOf = (asset: Asset) =>
    models?.find((m) => m.providerId === asset.providerId && m.modelId === asset.modelId)?.displayName ??
    asset.modelId ??
    undefined;
  return (
    <Surface variant="block" className="w-full shrink-0">
      <div className="flex w-full items-center justify-between">
        <SectionLabel>{t("assets.detail.editedFrom.label")}</SectionLabel>
        {hasPrompt ? <CopyChip text={prompt} /> : null}
      </div>
      {original ? (
        <LineageRow
          thumb={<ReferenceThumb asset={original} primary={false} />}
          title={titleOf(original.prompt, modelOf(original))}
          subtitle={t("assets.detail.editedFrom.original")}
        >
          <Button variant="ghost" size="s" onClick={() => onOpen(original)}>
            {t("assets.detail.editedFrom.open")}
          </Button>
        </LineageRow>
      ) : null}
      {mask ? (
        <LineageRow
          thumb={<MaskThumb imageId={original?.id ?? id} maskUrl={mask.fileUrl} className="size-54" />}
          title={t("assets.detail.editedFrom.mask")}
          subtitle={maskNote}
        />
      ) : null}
      {first ? (
        <LineageRow
          thumb={
            <ReferenceThumb
              asset={first}
              primary={false}
              label={t("assets.detail.reference", { index: 1 })}
              onOpen={() => onOpen(first)}
            />
          }
          title={t("assets.detail.editedFrom.references")}
          subtitle={t("assets.detail.editedFrom.referenceCount", { count: references.length })}
        />
      ) : null}
      <p
        className={cn(
          "w-full whitespace-pre-wrap break-words text-small leading-[1.45]",
          hasPrompt ? "text-text-primary" : "text-text-tertiary",
        )}
      >
        {hasPrompt ? prompt : t("assets.detail.noPrompt")}
      </p>
      {onEditAgain && original ? (
        <Button variant="secondary" size="l" icon={Brush} onClick={onEditAgain} className="w-full">
          {t(marked ? "assets.detail.editedFrom.editAgainMarks" : "assets.detail.editedFrom.editAgain")}
        </Button>
      ) : null}
    </Surface>
  );
}

/** A thumb, then its title and a second line, then whatever the row offers (Open). */
function LineageRow({
  thumb,
  title,
  subtitle,
  children,
}: {
  thumb: ReactNode;
  title: string;
  subtitle: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="flex w-full items-center gap-10">
      {thumb}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="truncate text-small font-medium text-text-primary">{title}</span>
        {subtitle ? <span className="w-full text-caption text-text-tertiary">{subtitle}</span> : null}
      </div>
      {children}
    </div>
  );
}

// DETAILS (design f4Nwvf)

function DetailsSection({
  asset,
  folders,
  speed,
  models,
  video,
  cost,
  format,
  upscaled,
  files,
}: {
  asset: DetailPanelProps["asset"];
  folders: readonly Folder[] | undefined;
  speed: RunSpeedInfo | null;
  models: readonly ModelListItem[] | undefined;
  video?: VideoRequest | undefined;
  cost?: string | undefined;
  /** A layer's Size row names its file type, and its Details stop at Cost (design lyJVqwC6sG). */
  format?: string | undefined;
  upscaled?: DetailPanelProps["upscaled"];
  files?: string | undefined;
}) {
  const speedName = useSpeedName();
  const providerId = asset.providerId;
  const model =
    providerId && asset.modelId
      ? models?.find((m) => m.providerId === providerId && m.modelId === asset.modelId)
      : undefined;
  const logo = logoFor(providerId ?? undefined);
  const modelName = model?.displayName ?? asset.modelId;

  let speedValue: string | null = null;
  if (speed && providerId && providerId !== "local") {
    const name = speedName(providerId, speed.speed);
    // It asked for a speed this model doesn't have, so it ran at Standard (§4.3), in the
    // composer's words.
    speedValue =
      speed.requested && speed.requested !== speed.speed
        ? t("speed.standardForModel", { speed: name })
        : name;
  }

  return (
    <Surface variant="block" className="w-full shrink-0">
      <SectionLabel>{t("assets.detail.details")}</SectionLabel>
      <KeyValueList>
        {/* An upload has no model; the first row says where it came from instead. */}
        {asset.kind === "uploaded" && !modelName ? (
          <KeyValueRow label={t("assets.detail.source")} value={t("assets.detail.uploaded")} />
        ) : null}
        {upscaled ? (
          <KeyValueRow label={t("assets.detail.madeWith")} value={upscaled.madeWith} />
        ) : modelName ? (
          <KeyValueRow
            label={t("assets.detail.model")}
            value={modelName}
            glyph={logo ? <ProviderLogo provider={logo} /> : undefined}
          />
        ) : null}
        {files ? <KeyValueRow label={t("assets.detail.files")} value={files} /> : null}
        {speedValue ? <KeyValueRow label={t("assets.detail.speed")} value={speedValue} /> : null}
        {video?.seconds !== undefined ? (
          <KeyValueRow
            label={t("assets.detail.length")}
            value={
              video.audio
                ? t("assets.detail.lengthWithSound", { seconds: video.seconds })
                : t("video.duration", { seconds: video.seconds })
            }
          />
        ) : null}
        <KeyValueRow
          label={t("assets.detail.size")}
          value={
            video?.resolution
              ? t("assets.detail.sizeValueVideo", {
                  width: asset.width,
                  height: asset.height,
                  resolution: video.resolution,
                })
              : format
                ? t("layers.from.size", { width: asset.width, height: asset.height, format })
                : upscaled
                  ? t("upscale.sizeTier", {
                      width: String(asset.width),
                      height: String(asset.height),
                      tier: upscaled.tier,
                    })
                  : t("assets.detail.sizeValue", { width: asset.width, height: asset.height })
          }
          mono
        />
        {cost ? <KeyValueRow label={t("assets.detail.cost")} value={cost} mono /> : null}
        {format ? null : (
          <KeyValueRow label={t("assets.detail.created")} value={formatDateTime(asset.createdAt)} />
        )}
        {folders ? <FoldersRow folders={folders} /> : null}
      </KeyValueList>
    </Surface>
  );
}

const SHOWN_FOLDERS = 2;

/** A chip per folder, which opens it; past two, "+N" lists the rest; none reads "None" (§4.0). */
function FoldersRow({ folders }: { folders: readonly Folder[] }) {
  const navigate = useNavigate();
  const sorted = [...folders].sort(compareFolders);
  const shown = sorted.slice(0, SHOWN_FOLDERS);
  const rest = sorted.slice(SHOWN_FOLDERS);
  const openFolder = (id: string) => navigate(libraryHref({ view: "folder", folderId: id }));
  return (
    // Row / Key value, with the chips (value frame gap 4) in place of the text.
    <div className="flex w-full items-center justify-between gap-8">
      <dt className="shrink-0 text-small text-text-secondary">{t("assets.detail.folders")}</dt>
      <dd className="flex min-w-0 items-center justify-end gap-4">
        {sorted.length === 0 ? (
          <span className="text-small text-text-primary">{t("assets.detail.noFolders")}</span>
        ) : null}
        {shown.map((folder) => (
          <FolderChip key={folder.id} name={folder.name} onClick={() => openFolder(folder.id)} />
        ))}
        {rest.length ? (
          <Menu>
            <MenuTrigger asChild>
              <MiniChip
                label={t("assets.detail.moreFolders", { count: rest.length })}
                aria-label={t("assets.detail.otherFolders")}
              />
            </MenuTrigger>
            <MenuContent align="end">
              {rest.map((folder) => (
                <MenuItem key={folder.id} icon={FolderIcon} onSelect={() => openFolder(folder.id)}>
                  {folder.name}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </dd>
    </div>
  );
}

/**
 * Chip / Mini / Outline with the folder icon. Its own element rather than MiniChip, because a long
 * name has to shrink and end in an ellipsis to fit beside the key.
 */
function FolderChip({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={name}
      onClick={onClick}
      className="inline-flex min-w-0 cursor-pointer items-center gap-4 rounded-6 px-7 py-3 inset-ring inset-ring-border text-micro font-medium text-text-secondary transition-colors hover:text-text-primary"
    >
      <FolderIcon size={11} aria-hidden className="shrink-0" />
      <span className="truncate">{name}</span>
    </button>
  );
}

// Footers

/** Wraps a control in a tooltip when there's something to say. */
function Hint({ content, shortcut, children }: { content?: string; shortcut?: string; children: ReactNode }) {
  if (!content) return children;
  return (
    <Tooltip content={content} shortcut={shortcut}>
      {children}
    </Tooltip>
  );
}

/** Detail / Actions / Assets, With Edit and Uploaded (design AtTwE, CIfbbd5WMA, smL0PuARml). */
function LibraryActions({
  id,
  uploaded,
  actions,
}: {
  id: string;
  uploaded: boolean;
  actions: DetailActions;
}) {
  const [filing, setFiling] = useState(false);
  const replayHint = actions.canReplay ? undefined : t("assets.detail.notMadeHere");
  const recreateHint = actions.canReplay
    ? actions.recreateInexact
      ? t("feed.tile.recreateInexact")
      : undefined
    : uploaded
      ? t("assets.detail.uploadedNoPrompt")
      : replayHint;
  const favouriteLabel = actions.favourite ? t("assets.detail.unfavorite") : t("assets.detail.favorite");
  return (
    <div className="flex w-full shrink-0 flex-col gap-8">
      {/* Recreate row: Recreate, and Edit beside it, which stays on even when Recreate can't. */}
      <div className="flex w-full gap-8">
        {actions.noRecreate ? null : (
          <Hint content={recreateHint}>
            <Button
              icon={RefreshCw}
              price={actions.canReplay ? actions.recreatePrice : undefined}
              loading={actions.recreating}
              aria-disabled={!actions.canReplay || undefined}
              onClick={actions.canReplay ? actions.onRecreate : undefined}
              className={cn("min-w-0 flex-1", !actions.canReplay && "cursor-default opacity-40")}
            >
              {t("assets.detail.recreate")}
            </Button>
          </Hint>
        )}
        {actions.onEdit ? (
          <Button variant="secondary" size="l" icon={Brush} onClick={actions.onEdit}>
            {t("assets.detail.edit")}
          </Button>
        ) : null}
        {actions.upscale}
      </div>
      <div className="flex w-full gap-8">
        <Hint content={replayHint}>
          <Button
            variant="secondary"
            size="l"
            icon={PencilLine}
            aria-disabled={!actions.canReplay || undefined}
            onClick={actions.canReplay ? actions.onReuse : undefined}
            className={cn("flex-1", !actions.canReplay && "cursor-default opacity-40")}
          >
            {t("assets.detail.reuse")}
          </Button>
        </Hint>
        {actions.onCopyImage ? (
          <Button variant="secondary" size="l" icon={Copy} onClick={actions.onCopyImage} className="flex-1">
            {t("assets.detail.copyImage")}
          </Button>
        ) : null}
      </div>
      {/* An SVG beside the image gets its own row, and Download names the PNG (5tLc9NpJLx). */}
      {actions.onDownloadSvg ? (
        <Button
          variant="secondary"
          size="l"
          icon={FileCode2}
          onClick={actions.onDownloadSvg}
          className="w-full"
        >
          {t("svg.download")}
        </Button>
      ) : null}
      <div className="flex w-full gap-8">
        <Button variant="secondary" size="l" icon={Download} onClick={actions.onDownload} className="flex-1">
          {t(actions.onDownloadSvg ? "svg.downloadPng" : "assets.detail.download")}
        </Button>
        <Tooltip content={favouriteLabel} shortcut="F">
          <IconButton
            variant="secondary"
            size="44x40"
            icon={Heart}
            label={favouriteLabel}
            aria-pressed={actions.favourite}
            onClick={actions.onFavourite}
            // Filled accent when on (§4.0).
            className={cn(actions.favourite && "text-accent [&>svg]:fill-current")}
          />
        </Tooltip>
        {/* The library's picker, anchored to the button, on or off per folder for this image (§4.0). */}
        <AddToFolderPopover ids={[id]} open={filing} onOpenChange={setFiling} side="top" align="end">
          <IconButton
            variant="secondary"
            size="44x40"
            icon={FolderInput}
            label={t("assets.detail.addToFolder")}
          />
        </AddToFolderPopover>
        <IconButton
          variant="secondary"
          size="44x40"
          icon={Trash2}
          tone="danger"
          label={t("assets.detail.delete")}
          onClick={actions.onDelete}
        />
      </div>
    </div>
  );
}

/**
 * A layer's footer (design lyJVqwC6sG, Actions): Edit this layer, Use as reference, then Download,
 * Favorite, Add to folder and More (Copy image, Delete). A layer has no run of its own to recreate
 * or reuse.
 */
function LayerActions({
  id,
  actions,
  onUseAsReference,
}: {
  id: string;
  actions: DetailActions;
  onUseAsReference: () => void;
}) {
  const [filing, setFiling] = useState(false);
  const favouriteLabel = actions.favourite ? t("assets.detail.unfavorite") : t("assets.detail.favorite");
  return (
    <div className="flex w-full shrink-0 flex-col gap-8">
      {actions.onEdit ? (
        <Button icon={Pencil} onClick={actions.onEdit} className="w-full">
          {t("layers.actions.edit")}
        </Button>
      ) : null}
      <Button variant="secondary" size="l" icon={ImageIcon} onClick={onUseAsReference} className="w-full">
        {t("layers.actions.reference")}
      </Button>
      <div className="flex w-full gap-8">
        <Button variant="secondary" size="l" icon={Download} onClick={actions.onDownload} className="flex-1">
          {t("assets.detail.download")}
        </Button>
        <Tooltip content={favouriteLabel} shortcut="F">
          <IconButton
            variant="secondary"
            size="44x40"
            icon={Heart}
            label={favouriteLabel}
            aria-pressed={actions.favourite}
            onClick={actions.onFavourite}
            className={cn(actions.favourite && "text-accent [&>svg]:fill-current")}
          />
        </Tooltip>
        <AddToFolderPopover ids={[id]} open={filing} onOpenChange={setFiling} side="top" align="end">
          <IconButton
            variant="secondary"
            size="44x40"
            icon={FolderIcon}
            label={t("assets.detail.addToFolder")}
          />
        </AddToFolderPopover>
        <Menu>
          <MenuTrigger asChild>
            <IconButton variant="secondary" size="44x40" icon={Ellipsis} label={t("assets.card.more")} />
          </MenuTrigger>
          <MenuContent align="end" side="top">
            {actions.onCopyImage ? (
              <MenuItem icon={Copy} onSelect={actions.onCopyImage}>
                {t("assets.detail.copyImage")}
              </MenuItem>
            ) : null}
            <MenuItem icon={Trash2} onSelect={actions.onDelete}>
              {t("assets.detail.delete")}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </div>
  );
}

/** Detail / Actions / Trash (design jQQ6s): Restore and Delete for good. */
function TrashActions({ actions }: { actions: DetailActions }) {
  return (
    <div className="flex w-full shrink-0 gap-8">
      <Button icon={RotateCcw} loading={actions.restoring} onClick={actions.onRestore} className="flex-1">
        {t("assets.detail.restore")}
      </Button>
      <Button variant="danger-ghost" onClick={actions.onDeleteForGood} className="flex-1">
        {t("assets.detail.deleteForGood")}
      </Button>
    </div>
  );
}
