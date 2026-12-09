import { assetsSpec } from "@openfield/canvas/nodes/assets/spec";
import { editSpec } from "@openfield/canvas/nodes/edit/spec";
import { generateSpec } from "@openfield/canvas/nodes/generate/spec";
import { layersSpec } from "@openfield/canvas/nodes/layers/spec";
import { promptSpec } from "@openfield/canvas/nodes/prompt/spec";
import { uploadSpec } from "@openfield/canvas/nodes/upload/spec";
import { upscaleSpec } from "@openfield/canvas/nodes/upscale/spec";
import { variationsSpec } from "@openfield/canvas/nodes/variations/spec";
import { videoSpec } from "@openfield/canvas/nodes/video/spec";
import { Brush, Film, Images, Layers, LayoutGrid, Maximize2, Sparkles, Type, Upload } from "lucide-react";
import { AssetsNode } from "./assets/assets-node";
import { editBox, editRest } from "./edit/card-media";
import { EditInspector } from "./edit/edit-inspector";
import { EditNode } from "./edit/edit-node";
import { generateBox, generateRest } from "./generate/card-media";
import { GenerateInspector } from "./generate/generate-inspector";
import { GenerateNode } from "./generate/generate-node";
import { LayersInspector } from "./layers/layers-inspector";
import { LayersNode } from "./layers/layers-node";
import { PromptNode } from "./prompt/prompt-node";
import { defineNode, type NodeDefinition } from "./registry";
import { UploadNode } from "./upload/upload-node";
import { UpscaleInspector } from "./upscale/upscale-inspector";
import { UpscaleNode } from "./upscale/upscale-node";
import { variationsBoxOf, variationsRest } from "./variations/box";
import { VariationsInspector } from "./variations/variations-inspector";
import { VariationsNode } from "./variations/variations-node";
import { videoBox, videoRest } from "./video/card-media";
import { VideoInspector } from "./video/video-inspector";
import { VideoNode } from "./video/video-node";

// Data node definitions, in catalogue order: Prompt, Upload, Assets, Generate, Edit, Variations,
// Layers, Upscale, Video. Each is its pure spec (@openfield/canvas, which the engine, its tests and the server use)
// plus its icon and React parts.
// Style (M4-20) joins this list when it ships; until then a saved node of that type opens as the
// editor's placeholder and saves back unchanged.

export const DATA_NODES: readonly NodeDefinition[] = [
  defineNode({ ...promptSpec, icon: Type, Component: PromptNode }),
  defineNode({ ...uploadSpec, icon: Upload, Component: UploadNode }),
  defineNode({ ...assetsSpec, icon: Images, Component: AssetsNode }),
  defineNode({
    ...generateSpec,
    icon: Sparkles,
    box: generateBox,
    rest: generateRest,
    Component: GenerateNode,
    Inspector: GenerateInspector,
  }),
  defineNode({
    ...editSpec,
    icon: Brush,
    box: editBox,
    rest: editRest,
    Component: EditNode,
    Inspector: EditInspector,
  }),
  defineNode({
    ...variationsSpec,
    icon: LayoutGrid,
    box: variationsBoxOf,
    rest: variationsRest,
    Component: VariationsNode,
    Inspector: VariationsInspector,
  }),
  defineNode({ ...layersSpec, icon: Layers, Component: LayersNode, Inspector: LayersInspector }),
  defineNode({ ...upscaleSpec, icon: Maximize2, Component: UpscaleNode, Inspector: UpscaleInspector }),
  defineNode({
    ...videoSpec,
    icon: Film,
    box: videoBox,
    rest: videoRest,
    Component: VideoNode,
    Inspector: VideoInspector,
  }),
];
