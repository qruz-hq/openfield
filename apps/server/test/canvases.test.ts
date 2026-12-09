import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CANVAS_AUTO_VERSION_MS,
  CANVAS_PREVIEW_MAX_NODES,
  type CanvasDetail,
  canvasConflictResponseSchema,
  canvasDetailSchema,
  canvasesListResponseSchema,
  canvasPatchResponseSchema,
  canvasPreviewResponseSchema,
  canvasTemplatesResponseSchema,
  canvasVersionDetailSchema,
  canvasVersionSchema,
  canvasVersionsResponseSchema,
  errorEnvelopeSchema,
  newId,
  okResponseSchema,
} from "@openfield/core";
import { type CanvasDocument, canvasDocumentSchema } from "@openfield/core/canvas";
import { getCanvas, listCanvasVersions, pruneVersions } from "@openfield/db";
import { serverEngineContext } from "../src/canvas/engine-context";
import { image, libraryImages, MODEL, newCanvas } from "./canvas-helpers";
import { saveKey, startTestServer, type TestServer } from "./helpers";

// Canvas documents (M4-01, M4-11, M4-14, M4-15): every response parsed with its core schema.

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** The document as saved. */
function readSaved(id: string): CanvasDocument {
  return canvasDocumentSchema.parse(getCanvas(server!.services.db, id)!.graph);
}

/** A small graph: a prompt wired into a generator. */
function withNodes(doc: CanvasDocument, text = "a lighthouse"): CanvasDocument {
  return {
    ...doc,
    nodes: [
      {
        id: "n_prompt",
        type: "prompt",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        size: { w: 296, h: 151 },
        parentId: null,
        collapsed: false,
        title: null,
        params: { text },
        presetLocks: [],
        result: null,
      },
      {
        id: "n_gen",
        type: "image.generate",
        typeVersion: 1,
        position: { x: 400, y: 0 },
        parentId: null,
        collapsed: false,
        title: null,
        params: { prompt: "" },
        presetLocks: [],
        result: null,
      },
    ],
    edges: [
      {
        id: "e_1",
        source: "n_prompt",
        sourceHandle: "text",
        target: "n_gen",
        targetHandle: "prompt",
        order: 0,
        kind: "data",
      },
    ],
  };
}

describe("canvas documents", () => {
  test("create, open, list, rename and delete", async () => {
    server = await startTestServer();
    const created = await newCanvas(server);
    expect(created).toMatchObject({ name: "Untitled", graphVersion: 1 });
    expect(created.graph).toMatchObject({ id: created.id, name: "Untitled", nodes: [], edges: [] });

    const opened = await server.json(`/api/canvases/${created.id}`);
    expect(canvasDetailSchema.parse(opened.body)).toEqual({
      ...created,
      missingAssetIds: [],
      assetSizes: {},
      previewAt: null,
    });

    const named = await newCanvas(server, { name: "Harbor study" });
    const list = canvasesListResponseSchema.parse((await server.json("/api/canvases")).body);
    // Last edited first.
    expect(list.map((c) => c.id)).toEqual([named.id, created.id]);
    expect(list[0]).toMatchObject({
      name: "Harbor study",
      nodeCount: 0,
      previewUrl: null,
      coverAssetId: null,
    });
    const found = canvasesListResponseSchema.parse((await server.json("/api/canvases?q=harbor")).body);
    expect(found.map((c) => c.id)).toEqual([named.id]);
    // A LIKE wildcard in the search is taken literally.
    expect(canvasesListResponseSchema.parse((await server.json("/api/canvases?q=%25")).body)).toEqual([]);

    const renamed = await server.json(`/api/canvases/${created.id}`, {
      method: "PATCH",
      body: { name: "Lighthouse", graphVersion: 1 },
    });
    expect(canvasPatchResponseSchema.parse(renamed.body).graphVersion).toBe(2);
    const after = canvasDetailSchema.parse((await server.json(`/api/canvases/${created.id}`)).body);
    // The name column and the document agree.
    expect([after.name, after.graph.name]).toEqual(["Lighthouse", "Lighthouse"]);

    await server.json(`/api/canvases/${created.id}/versions`, { method: "POST", body: { label: "Keep" } });
    const deleted = await server.json(`/api/canvases/${created.id}`, { method: "DELETE" });
    okResponseSchema.parse(deleted.body);
    expect((await server.json(`/api/canvases/${created.id}`)).status).toBe(404);
    // Gone for good, versions with it (§7.3).
    expect(getCanvas(server.services.db, created.id, { includeDeleted: true })).toBeUndefined();
    expect(listCanvasVersions(server.services.db, created.id)).toEqual([]);
    expect(canvasesListResponseSchema.parse((await server.json("/api/canvases")).body)).toHaveLength(1);
    expect((await server.json(`/api/canvases/${created.id}`, { method: "DELETE" })).status).toBe(404);
  });

  test("opening names the images that aren't here and gives the size of those that are", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const [here] = await libraryImages(server, 1);
    const gone = newId();
    const graph = withNodes(canvas.graph);
    graph.nodes.push({
      ...graph.nodes[1]!,
      id: "n_upload",
      type: "image.upload",
      params: { assetIds: [here!, gone] },
    });
    await server.json(`/api/canvases/${canvas.id}`, { method: "PATCH", body: { graph, graphVersion: 1 } });
    const opened = canvasDetailSchema.parse((await server.json(`/api/canvases/${canvas.id}`)).body);
    expect(opened.missingAssetIds).toEqual([gone]);
    // Image cards open at the image's exact shape (32×24 here), not a thumbnail's rounded one.
    expect(opened.assetSizes).toEqual({ [here!]: { w: 32, h: 24 } });
  });

  test("autosave rejects a stale graphVersion with the server's copy", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const graph = withNodes(canvas.graph);
    const saved = await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph, graphVersion: 1 },
    });
    expect(saved.status).toBe(200);
    expect(canvasPatchResponseSchema.parse(saved.body).graphVersion).toBe(2);

    // A second tab still on version 1.
    const stale = await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: canvas.graph, graphVersion: 1 },
    });
    expect(stale.status).toBe(409);
    const conflict = canvasConflictResponseSchema.parse(stale.body);
    expect(conflict.error).toMatchObject({ code: "conflict", field: "graphVersion" });
    expect(conflict.canvas.graphVersion).toBe(2);
    expect(conflict.canvas.graph.nodes.map((n) => n.id)).toEqual(["n_prompt", "n_gen"]);

    // A tab on version 1 whose copy says the same (both wrote a run's results) isn't a conflict.
    const same = await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: { ...graph, viewport: { x: 40, y: 0, zoom: 1 } }, graphVersion: 1 },
    });
    expect(same.status).toBe(200);
    expect(canvasPatchResponseSchema.parse(same.body).graphVersion).toBe(2);
    expect(getCanvas(server.services.db, canvas.id)!.nodeCount).toBe(2);
  });

  test("a pan, a zoom or a card's measured size is saved without a new version", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const graph = withNodes(canvas.graph);
    const patch = async (body: { graph: CanvasDocument; graphVersion: number }) =>
      canvasPatchResponseSchema.parse(
        (await server!.json(`/api/canvases/${canvas.id}`, { method: "PATCH", body })).body,
      );
    expect((await patch({ graph, graphVersion: 1 })).graphVersion).toBe(2);
    const edited = getCanvas(server.services.db, canvas.id)!;

    // The view moves: saved, same version, and the canvas isn't "edited" again.
    const panned = { ...graph, viewport: { x: -320, y: 40, zoom: 0.5 } };
    expect(await patch({ graph: panned, graphVersion: 2 })).toEqual({
      graphVersion: 2,
      updatedAt: edited.updatedAt,
    });
    expect(readSaved(canvas.id).viewport).toEqual({ x: -320, y: 40, zoom: 0.5 });

    // A Generate card takes its image's shape: nobody resizes those by hand, so it's no edit either.
    const measured = {
      ...panned,
      nodes: panned.nodes.map((n) => (n.id === "n_gen" ? { ...n, size: { w: 270, h: 480 } } : n)),
    };
    expect((await patch({ graph: measured, graphVersion: 2 })).graphVersion).toBe(2);
    expect(readSaved(canvas.id).nodes[1]!.size).toEqual({ w: 270, h: 480 });

    // An agent that read version 2 before all that still edits it.
    const edit = await server.json(`/api/canvases/${canvas.id}/edits`, {
      method: "POST",
      body: {
        edits: [{ op: "update_node", id: "n_prompt", params: { text: "a harbour" } }],
        graphVersion: 2,
      },
    });
    expect(edit.status).toBe(200);

    // Resizing a Prompt node is the person's own change: a new version.
    const resized = {
      ...readSaved(canvas.id),
      nodes: readSaved(canvas.id).nodes.map((n) =>
        n.id === "n_prompt" ? { ...n, size: { w: 400, h: 200 } } : n,
      ),
    };
    expect((await patch({ graph: resized, graphVersion: 3 })).graphVersion).toBe(4);
  });

  test("a view saved on its own lands in the saved copy, whatever version the tab read", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const graph = withNodes(canvas.graph);
    const patch = async (body: Record<string, unknown>) =>
      server!.json(`/api/canvases/${canvas.id}`, { method: "PATCH", body });
    expect((await patch({ graph, graphVersion: 1 })).status).toBe(200);
    const edited = getCanvas(server.services.db, canvas.id)!;

    const view = await patch({ viewport: { x: -320, y: 40, zoom: 0.5 }, graphVersion: 2 });
    expect(canvasPatchResponseSchema.parse(view.body)).toEqual({
      graphVersion: 2,
      updatedAt: edited.updatedAt,
    });
    expect(readSaved(canvas.id).viewport).toEqual({ x: -320, y: 40, zoom: 0.5 });
    expect(readSaved(canvas.id).nodes.map((n) => n.id)).toEqual(["n_prompt", "n_gen"]);

    // A tab still on version 1 isn't refused, and isn't told it's caught up either: it keeps its own.
    const stale = await patch({ viewport: { x: 0, y: 0, zoom: 2 }, graphVersion: 1 });
    expect(canvasPatchResponseSchema.parse(stale.body).graphVersion).toBe(1);
    expect(readSaved(canvas.id).viewport).toEqual({ x: 0, y: 0, zoom: 2 });
    expect(getCanvas(server.services.db, canvas.id)!.graphVersion).toBe(2);
  });

  test("the server keeps the id and name, whatever the document says", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server, { name: "Mine" });
    const res = await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: { ...canvas.graph, id: newId(), name: "Someone else's" }, graphVersion: 1 },
    });
    expect(res.status).toBe(200);
    const after = canvasDetailSchema.parse((await server.json(`/api/canvases/${canvas.id}`)).body);
    expect(after.graph).toMatchObject({ id: canvas.id, name: "Mine" });
  });

  test("a new canvas leaves its Edit nodes to the default for the image they get, one that takes a mask first", async () => {
    server = await startTestServer();
    await saveKey(server);
    await server.json("/api/settings", { method: "PATCH", body: { defaultModel: MODEL } });
    const withEdit = (): CanvasDocument => {
      const doc = withNodes(
        canvasDocumentSchema.parse({
          schema: "openfield.canvas/1",
          id: newId(),
          name: "Edits",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [],
          edges: [],
          meta: {},
        }),
      );
      const edit = { ...doc.nodes[1]!, id: "n_edit", type: "image.edit" as const, params: { prompt: "" } };
      return { ...doc, nodes: [...doc.nodes, edit] };
    };
    const modelOf = (canvas: CanvasDetail, id: string) =>
      canvas.graph.nodes.find((n) => n.id === id)!.params.model;

    // Only Google's key: Nano Banana 3 is its one model that takes a mask, so an Edit node with none
    // chosen runs on it. The node isn't stamped: which model fits depends on the image it gets.
    const google = await newCanvas(server, { graph: withEdit() });
    expect(modelOf(google, "n_gen")).toBe(MODEL);
    expect(modelOf(google, "n_edit")).toBeUndefined();
    const ctx = serverEngineContext(server.services);
    expect(ctx.defaultEditModel).toBe("google:gemini-nano-banana-3");
    expect(ctx.defaultEditModelFor?.({ width: 1024, height: 1024 })).toBe("google:gemini-nano-banana-3");
    // Past its limits there's no other mask model ready: it stays, and the node says why.
    expect(ctx.defaultEditModelFor?.({ width: 4096, height: 4096 })).toBe("google:gemini-nano-banana-3");

    // Another that takes a mask ready: the default model wins when it's one of them.
    await server.json("/api/settings/keys/openai", {
      method: "PUT",
      body: { apiKey: "sk-test-0123456789abcdefghijklmnop" },
    });
    // With OpenAI's key too, Nano Banana 3 stays first for an image it takes, and a photo past its
    // limits goes to the other model that takes a mask.
    const fallback = serverEngineContext(server.services);
    expect(fallback.defaultEditModelFor?.({ width: 1024, height: 1024 })).toBe("google:gemini-nano-banana-3");
    expect(fallback.defaultEditModelFor?.({ width: 4096, height: 4096 })).toBe(
      "openai:gpt-image-2.5-sunburst",
    );
    expect(fallback.defaultEditModelFor?.({ width: 400, height: 300 })).toBe("openai:gpt-image-2.5-sunburst");
    await server.json("/api/settings", {
      method: "PATCH",
      body: { defaultModel: "openai:gpt-image-2.5-sunburst" },
    });
    const both = await newCanvas(server, { graph: withEdit() });
    expect(modelOf(both, "n_gen")).toBe("openai:gpt-image-2.5-sunburst");
    expect(modelOf(both, "n_edit")).toBeUndefined();
    expect(serverEngineContext(server.services).defaultEditModel).toBe("openai:gpt-image-2.5-sunburst");
    // A model already chosen stays.
    const chosen = withEdit();
    chosen.nodes[2]!.params.model = MODEL;
    expect(modelOf(await newCanvas(server, { graph: chosen }), "n_edit")).toBe(MODEL);
  });

  test("a new canvas and an import get the default model on their generators", async () => {
    server = await startTestServer();
    await saveKey(server);
    await server.json("/api/settings", { method: "PATCH", body: { defaultModel: MODEL } });
    const imported = await newCanvas(server, {
      graph: withNodes(
        canvasDocumentSchema.parse({
          schema: "openfield.canvas/1",
          id: newId(),
          name: "From a file",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [],
          edges: [],
          meta: { previewPath: "canvases/previews/elsewhere.png" },
        }),
      ),
    });
    expect(imported.name).toBe("From a file");
    expect(imported.graph.nodes[1]!.params.model).toBe(MODEL);
    // A preview path from another library is dropped.
    expect(imported.graph.meta.previewPath).toBeNull();

    const both = await server.json("/api/canvases", {
      method: "POST",
      body: { templateId: "storyboard", graph: imported.graph },
    });
    expect(both.status).toBe(400);
  });

  test("duplicate keeps results and names the copy", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server, { name: "Harbor" });
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: withNodes(canvas.graph), graphVersion: 1 },
    });
    const res = await server.json(`/api/canvases/${canvas.id}/duplicate`, { method: "POST" });
    expect(res.status).toBe(201);
    const copy = canvasDetailSchema.parse(res.body);
    expect(copy.id).not.toBe(canvas.id);
    expect(copy).toMatchObject({ name: "Harbor copy", graphVersion: 1 });
    expect(copy.graph.id).toBe(copy.id);
    expect(copy.graph.nodes).toHaveLength(2);
  });

  test("unknown ids are 404 and bad bodies are 400", async () => {
    server = await startTestServer();
    expect((await server.json(`/api/canvases/${newId()}`)).status).toBe(404);
    const canvas = await newCanvas(server);
    const bad = await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: { ...canvas.graph, nodes: [{ id: "x" }] }, graphVersion: 1 },
    });
    expect(bad.status).toBe(400);
    expect(errorEnvelopeSchema.parse(bad.body).error.code).toBe("bad_request");
  });
});

describe("version history (M4-11)", () => {
  test("save, list, preview and restore, with a snapshot before restoring", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const first = withNodes(canvas.graph, "first idea");
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: first, graphVersion: 1 },
    });
    // The first real change starts the automatic history.
    let versions = canvasVersionsResponseSchema.parse(
      (await server.json(`/api/canvases/${canvas.id}/versions`)).body,
    );
    expect(versions.map((v) => [v.kind, v.nodeCount, v.edgeCount])).toEqual([["auto", 2, 1]]);

    const named = await server.json(`/api/canvases/${canvas.id}/versions`, {
      method: "POST",
      body: { label: "Before the big change" },
    });
    expect(named.status).toBe(201);
    const version = canvasVersionSchema.parse(named.body);
    expect(version).toMatchObject({ kind: "named", label: "Before the big change" });

    // A later edit within five minutes makes no automatic snapshot.
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: withNodes(canvas.graph, "second idea"), graphVersion: 2 },
    });
    versions = canvasVersionsResponseSchema.parse(
      (await server.json(`/api/canvases/${canvas.id}/versions`)).body,
    );
    expect(versions.map((v) => v.kind)).toEqual(["named", "auto"]);

    const preview = canvasVersionDetailSchema.parse(
      (await server.json(`/api/canvases/${canvas.id}/versions/${version.id}`)).body,
    );
    expect(preview.graph.nodes[0]!.params.text).toBe("first idea");

    const restored = await server.json(`/api/canvases/${canvas.id}/versions/${version.id}/restore`, {
      method: "POST",
    });
    const detail = canvasDetailSchema.parse(restored.body);
    expect(detail.graphVersion).toBe(4);
    expect(detail.graph.nodes[0]!.params.text).toBe("first idea");
    versions = canvasVersionsResponseSchema.parse(
      (await server.json(`/api/canvases/${canvas.id}/versions`)).body,
    );
    expect(versions[0]!.kind).toBe("before_restore");
    const safety = canvasVersionDetailSchema.parse(
      (await server.json(`/api/canvases/${canvas.id}/versions/${versions[0]!.id}`)).body,
    );
    expect(safety.graph.nodes[0]!.params.text).toBe("second idea");

    expect((await server.json(`/api/canvases/${canvas.id}/versions/${newId()}`)).status).toBe(404);
  });

  test("safety snapshots keep their kind, are pruned with the automatic ones, and named ones stay", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const kinds = ["before_delete", "named", "before_import", "before_template"] as const;
    for (const kind of kinds) {
      const res = await server.json(`/api/canvases/${canvas.id}/versions`, {
        method: "POST",
        body: { kind },
      });
      expect(res.status).toBe(201);
      expect(canvasVersionSchema.parse(res.body).kind).toBe(kind);
    }
    // Only the server takes automatic and before-restore snapshots.
    for (const kind of ["auto", "before_restore"]) {
      const res = await server.json(`/api/canvases/${canvas.id}/versions`, {
        method: "POST",
        body: { kind },
      });
      expect(res.status).toBe(400);
    }
    expect(pruneVersions(server.services.db, canvas.id, 1)).toBe(2);
    expect(
      listCanvasVersions(server.services.db, canvas.id)
        .map((v) => v.kind)
        .sort(),
    ).toEqual(["before_template", "named"]);
  });

  test("an automatic snapshot waits five minutes after the last one", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: withNodes(canvas.graph, "a"), graphVersion: 1 },
    });
    // Age the snapshot past the gap.
    const old = new Date(Date.now() - CANVAS_AUTO_VERSION_MS - 1000).toISOString();
    server.services.db.$client.run("UPDATE canvas_versions SET created_at = ?", [old]);
    // Moving the view alone isn't a change worth a snapshot.
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: {
        graph: { ...withNodes(canvas.graph, "a"), viewport: { x: 5, y: 5, zoom: 2 } },
        graphVersion: 2,
      },
    });
    expect(listCanvasVersions(server.services.db, canvas.id)).toHaveLength(1);
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: withNodes(canvas.graph, "b"), graphVersion: 2 },
    });
    expect(listCanvasVersions(server.services.db, canvas.id)).toHaveLength(2);
  });
});

describe("templates (M4-14)", () => {
  test("the bundled templates list, and one opens as a runnable canvas", async () => {
    server = await startTestServer();
    await saveKey(server);
    // No default set: the first model that can run.
    const templates = canvasTemplatesResponseSchema.parse((await server.json("/api/canvas-templates")).body);
    expect(templates.map((t) => [t.id, t.source, t.name])).toEqual([
      ["compare-two-styles", "bundled", "Compare two styles"],
      ["from-a-reference", "bundled", "Start from a reference"],
      ["storyboard", "bundled", "Storyboard"],
    ]);
    const canvas = await newCanvas(server, { templateId: "storyboard" });
    expect(canvas.name).toBe("Storyboard");
    expect(canvas.graph.id).toBe(canvas.id);
    const generators = canvas.graph.nodes.filter((n) => n.type === "image.generate");
    expect(generators).toHaveLength(4);
    expect(generators.every((n) => n.params.model === "google:gemini-3-pro-image")).toBe(true);

    const missing = await server.json("/api/canvases", { method: "POST", body: { templateId: "nope" } });
    expect(missing.status).toBe(400);
    expect(errorEnvelopeSchema.parse(missing.body).error.userMessage).toBe(
      "That template isn't available anymore.",
    );
  });

  test("a template dropped into the library shows up; a broken one is left out", async () => {
    server = await startTestServer();
    const dir = join(server.home, "canvases", "templates");
    const canvas = await newCanvas(server, { name: "My flow" });
    await Bun.write(join(dir, "my-flow.ofcanvas.json"), JSON.stringify(canvas.graph));
    await Bun.write(join(dir, "broken.ofcanvas.json"), "{ nope");
    const templates = canvasTemplatesResponseSchema.parse((await server.json("/api/canvas-templates")).body);
    expect(templates.filter((t) => t.source === "user").map((t) => [t.id, t.name])).toEqual([
      ["user-my-flow", "My flow"],
    ]);
  });
});

describe("previews (M4-15)", () => {
  test("the browser's PNG is kept and served behind the session guard", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    const png = await image();
    const res = await server.request(`/api/canvases/${canvas.id}/preview`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: png,
    });
    expect(res.status).toBe(200);
    const { previewUrl } = canvasPreviewResponseSchema.parse(await res.json());
    expect(previewUrl).toStartWith(`/files/canvas-preview/${canvas.id}?v=`);

    const list = canvasesListResponseSchema.parse((await server.json("/api/canvases")).body);
    expect(list[0]!.previewUrl).toStartWith(`/files/canvas-preview/${canvas.id}?v=`);
    const file = await server.request(list[0]!.previewUrl!);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(png));
    expect((await server.request(list[0]!.previewUrl!, { session: false })).status).toBe(403);

    const notPng = await server.request(`/api/canvases/${canvas.id}/preview`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: "not an image",
    });
    expect(notPng.status).toBe(400);
  });

  test("deleting a canvas deletes its card picture", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    await server.request(`/api/canvases/${canvas.id}/preview`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: await image(),
    });
    const file = join(server.home, "canvases", "previews", `${canvas.id}.png`);
    expect(existsSync(file)).toBe(true);
    await server.json(`/api/canvases/${canvas.id}`, { method: "DELETE" });
    expect(existsSync(file)).toBe(false);
  });

  test("past the node limit the card falls back to its cover image", async () => {
    server = await startTestServer();
    const canvas = await newCanvas(server);
    await server.request(`/api/canvases/${canvas.id}/preview`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: await image(),
    });
    const many = {
      ...canvas.graph,
      nodes: Array.from({ length: CANVAS_PREVIEW_MAX_NODES + 1 }, (_, i) => ({
        ...withNodes(canvas.graph).nodes[0]!,
        id: `n_${i}`,
      })),
      edges: [],
    };
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: many, graphVersion: 1 },
    });
    const list = canvasesListResponseSchema.parse((await server.json("/api/canvases")).body);
    expect(list[0]).toMatchObject({ nodeCount: CANVAS_PREVIEW_MAX_NODES + 1, previewUrl: null });
    const refused = await server.request(`/api/canvases/${canvas.id}/preview`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: await image(),
    });
    expect(refused.status).toBe(400);
  });
});

describe("saving canvases as files (§7.8)", () => {
  test("with the setting on, each save writes the document beside the library", async () => {
    server = await startTestServer();
    await server.json("/api/settings", { method: "PATCH", body: { canvasFileWriteThrough: true } });
    const canvas = await newCanvas(server);
    const file = join(server.home, "canvases", `${canvas.id}.json`);
    expect(existsSync(file)).toBe(true);
    await server.json(`/api/canvases/${canvas.id}`, {
      method: "PATCH",
      body: { graph: withNodes(canvas.graph), graphVersion: 1 },
    });
    expect(canvasDocumentSchema.parse(JSON.parse(readFileSync(file, "utf8"))).nodes).toHaveLength(2);
    await server.json(`/api/canvases/${canvas.id}`, { method: "DELETE" });
    expect(existsSync(file)).toBe(false);
  });
});
