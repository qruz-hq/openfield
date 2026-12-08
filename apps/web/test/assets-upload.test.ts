// biome-ignore lint/style/noRestrictedImports: tests run under Bun, never in the browser.
import { describe, expect, test } from "bun:test";
import { isImageFile } from "../src/api/hooks/uploads";
import { uploadedMessage } from "../src/assets/upload";

const acme = { id: "01JFOLDER0000000000000000AC", name: "Acme" };

describe("upload to the library", () => {
  test("counts only the new images in All images", () => {
    expect(uploadedMessage({ uploaded: 3, duplicates: 0 })).toBe("Added 3 images.");
    expect(uploadedMessage({ uploaded: 3, duplicates: 2 })).toBe("Added 1 image.");
  });

  test("says so when every image was already in the library", () => {
    expect(uploadedMessage({ uploaded: 1, duplicates: 1 })).toBe("This image is already in your library.");
    expect(uploadedMessage({ uploaded: 2, duplicates: 2 })).toBe("These images are already in your library.");
  });

  test("in a folder, names the folder and counts what was filed", () => {
    expect(uploadedMessage({ uploaded: 2, duplicates: 1, folder: acme, filed: 2 })).toBe(
      "Added 2 images to Acme.",
    );
    expect(uploadedMessage({ uploaded: 1, duplicates: 1, folder: acme, filed: 0 })).toContain("Acme");
  });

  test("when filing into the folder failed, still says what reached the library", () => {
    expect(uploadedMessage({ uploaded: 2, duplicates: 0, folder: acme, filed: undefined })).toBe(
      "Added 2 images.",
    );
  });

  test("says nothing when no image made it", () => {
    expect(uploadedMessage({ uploaded: 0, duplicates: 0 })).toBeNull();
  });

  test("takes images by type or by name, and turns other files away", () => {
    expect(isImageFile(new File([], "a.bin", { type: "image/png" }))).toBe(true);
    expect(isImageFile(new File([], "IMG_0001.HEIC"))).toBe(true);
    expect(isImageFile(new File([], "notes.pdf", { type: "application/pdf" }))).toBe(false);
  });
});
