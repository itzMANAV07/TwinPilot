import { useGLTF } from "@react-three/drei";
import * as THREE from "three";
import type { GLTF, GLTFLoader } from "three-stdlib";
import { MODEL_PATHS } from "./sceneTheme";

export const ALL_MODEL_URLS = [
  MODEL_PATHS.CNC1,
  MODEL_PATHS.PRS1,
  MODEL_PATHS.CNV1,
  MODEL_PATHS.CHL1,
] as const;

let activeGlbFallbackHandler: (() => void) | null = null;
const patchedLoaders = new WeakSet<GLTFLoader>();

export function setGlbFallbackHandler(handler: (() => void) | null): void {
  activeGlbFallbackHandler = handler;
}

export const GLB_FAILED_FLAG = "__twinpilotGlbFailed";

function makeEmptyGltfPlaceholder(): GLTF {
  const scene = new THREE.Group();
  scene.userData[GLB_FAILED_FLAG] = true;
  return {
    scene,
    scenes: [],
    animations: [],
    cameras: [],
    parser: {} as GLTF["parser"],
    userData: { [GLB_FAILED_FLAG]: true },
    asset: { version: "2.0" },
  };
}

export function configureSafeGlbLoader(loader: GLTFLoader): void {
  if (patchedLoaders.has(loader)) return;
  patchedLoaders.add(loader);

  const origLoad = loader.load.bind(loader);
  loader.load = (url, onLoad, onProgress) => {
    const safeOnError = () => {
      activeGlbFallbackHandler?.();
      onLoad(makeEmptyGltfPlaceholder());
    };
    try {
      origLoad(url, onLoad, onProgress, safeOnError);
    } catch {
      safeOnError();
    }
  };

  const origParse = loader.parse.bind(loader);
  loader.parse = (data, path, onLoad) => {
    const safeParseError = () => {
      activeGlbFallbackHandler?.();
      onLoad(makeEmptyGltfPlaceholder());
    };
    try {
      origParse(data, path, onLoad, safeParseError);
    } catch {
      safeParseError();
    }
  };
}

export function preloadCellModelsOnOpen(onFallback: () => void): void {
  activeGlbFallbackHandler = onFallback;
  useGLTF.preload(
    ALL_MODEL_URLS as unknown as string[],
    false,
    false,
    configureSafeGlbLoader
  );
}
