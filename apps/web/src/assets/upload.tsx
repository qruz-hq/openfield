import { type Folder, t } from "@openfield/core";
import { Button } from "@openfield/ui";
import { Upload } from "lucide-react";
import { type DragEvent, useCallback, useRef, useState } from "react";
import { useAddToFolder } from "../api/hooks/folders";
import { refreshLibrary } from "../api/hooks/library";
import { isImageFile, UPLOAD_ACCEPT, uploadImages } from "../api/hooks/uploads";
import { errorMessage } from "../api/raw";
import { notify, notifyError } from "../lib/notify";

// Uploading straight into the library (design "Assets · Drop images to upload", "Assets ·
// Uploaded"): the Upload button in the header, or files dropped anywhere on the page. In a folder
// the images are filed there too. Uploads carry no event, so the lists are fetched again after.

type FolderRef = Pick<Folder, "id" | "name">;

/** What the toast says once the uploads are in, or null when nothing made it. */
export function uploadedMessage({
  uploaded,
  duplicates,
  folder,
  filed,
}: {
  /** Images that made it, new or already in the library. */
  uploaded: number;
  /** Of those, earlier uploads the library already had. */
  duplicates: number;
  folder?: FolderRef;
  /** How many were newly filed into the folder; undefined when filing failed. */
  filed?: number;
}): string | null {
  if (!uploaded) return null;
  if (folder && filed !== undefined) {
    return filed
      ? t("assets.toast.added", { count: filed, folder: folder.name })
      : t("assets.toast.alreadyIn", { count: uploaded, folder: folder.name });
  }
  const fresh = uploaded - duplicates;
  return fresh
    ? t("assets.upload.added", { count: fresh })
    : t("assets.upload.alreadyThere", { count: duplicates });
}

export function useLibraryUpload(folder: FolderRef | undefined) {
  const [pending, setPending] = useState(0);
  const addToFolder = useAddToFolder();
  const input = useRef<HTMLInputElement>(null);

  const upload = useCallback(
    async (files: readonly File[]) => {
      const images = files.filter(isImageFile);
      for (const file of files) {
        if (!isImageFile(file)) notifyError(t("composer.rejectedFile", { name: file.name }));
      }
      if (!images.length) return;
      setPending((n) => n + 1);
      try {
        const { assetIds, duplicates, failed } = await uploadImages(images);
        for (const { error } of failed) notifyError(errorMessage(error));
        if (!assetIds.length) return;
        let filed: number | undefined;
        if (folder) {
          // The mutation says why when this fails; the images are in the library either way.
          const result = await addToFolder
            .mutateAsync({ ids: assetIds, folderId: folder.id })
            .catch(() => null);
          filed = result?.changed.length;
        }
        await refreshLibrary();
        const message = uploadedMessage({
          uploaded: assetIds.length,
          duplicates: duplicates.length,
          folder,
          filed,
        });
        if (message) notify(message, { tone: "success" });
      } finally {
        setPending((n) => n - 1);
      }
    },
    [folder, addToFolder],
  );

  const picker = (
    <input
      ref={input}
      type="file"
      accept={UPLOAD_ACCEPT}
      multiple
      hidden
      onChange={(event) => {
        const chosen = [...(event.target.files ?? [])];
        event.target.value = "";
        if (chosen.length) void upload(chosen);
      }}
    />
  );

  return { upload, busy: pending > 0, pick: () => input.current?.click(), picker };
}

export type LibraryUpload = ReturnType<typeof useLibraryUpload>;

/** Button / Secondary / S / Icon, as the header's New folder. */
export function UploadButton({ upload }: { upload: LibraryUpload }) {
  return (
    <Button variant="secondary" size="s" icon={Upload} loading={upload.busy} onClick={upload.pick}>
      {t("assets.upload.button")}
    </Button>
  );
}

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

/**
 * Files dragged in from outside the app. Only drags that carry files count, so moving images and
 * folders inside the library (drag.tsx) never shows it.
 */
export function useFileDrop(onFiles: (files: File[]) => void, enabled: boolean) {
  const [over, setOver] = useState(false);
  const handlers = enabled
    ? {
        onDragOver: (event: DragEvent<HTMLElement>) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setOver(true);
        },
        onDragLeave: (event: DragEvent<HTMLElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        },
        onDrop: (event: DragEvent<HTMLElement>) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          setOver(false);
          onFiles([...event.dataTransfer.files]);
        },
      }
    : {};
  return { over: enabled && over, handlers };
}

/** The drop overlay: 12 in from the content's edges, a dashed accent outline, centered words. */
export function DropOverlay({ folderName }: { folderName: string | undefined }) {
  return (
    <div
      data-testid="library-drop"
      className="pointer-events-none absolute inset-12 z-20 flex flex-col items-center justify-center gap-12 rounded-16 border-2 border-dashed border-accent bg-elevated/90"
    >
      <span className="flex size-40 items-center justify-center rounded-full bg-elevated-2">
        <Upload size={18} aria-hidden className="text-text-secondary" />
      </span>
      <span className="flex flex-col items-center gap-4 text-center">
        <span className="text-body-strong text-text-primary">
          {folderName ? t("assets.upload.dropInto", { folder: folderName }) : t("assets.upload.drop")}
        </span>
        <span className="text-caption text-text-tertiary">{t("assets.upload.types")}</span>
      </span>
    </div>
  );
}
