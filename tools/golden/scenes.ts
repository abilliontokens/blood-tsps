// Golden "scenes": whole map squares built by the original SceneBuilder
// (NO_MODELS locs, smooth underlays), one record per square ("<mapX>/<mapY>").
// The field order is the schema shared with
// pkg/tsps/golden/scenes_tests.blood:
//   mapX, mapY, sizeX, sizeY, levels,
//   per level: heights/renderFlags/underlays/overlays/shapes/rotations/
//     collision columns (one i32[] per x column), tiles (below),
//     bridge replica presence per tile
// Tiles per (x, y): present, level fields, tile model (fields, faces,
// hidden faces), floor decoration, wall, wall decoration, locs.
// Entity kinds: 0 Model, 1 ModelData, 2 LocEntity, 3 none.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

const SQUARES: [number, number][] = [
    [50, 50], // Lumbridge
    [49, 54], // Grand Exchange
    [50, 54], // Varrock south
    [47, 50], // Port Sarim
    [48, 54], // Edgeville
    [32, 32], // empty wilderness square
];
const NO_SENTINEL = -1000000;

interface LocEntityLike {
    id: number;
    type: number;
    rotation: number;
    level: number;
    tileX: number;
    tileY: number;
    seqId: number;
    seqRandomStart: boolean;
    seqOverride?: number;
    seqRandomStartOverride?: boolean;
}

interface SceneLocLike {
    tag: bigint;
    flags: number;
    x: number;
    y: number;
    height: number;
    entity: unknown;
}

interface LocLike extends SceneLocLike {
    level: number;
    rotation: number;
    startX: number;
    startY: number;
    endX: number;
    endY: number;
}

interface VertexLike {
    x: number;
    y: number;
    z: number;
    hsl: number;
    u: number;
    v: number;
    textureId: number;
}

interface FaceLike {
    isOverlay: boolean;
    waterFillsGap?: true;
    vertices: VertexLike[];
}

interface SceneTileModelLike {
    shape: number;
    rotation: number;
    textureId: number;
    underlayId: number;
    overlayId: number;
    vertexCount: number;
    hasInvalidFaceColor: boolean;
    isFloorHole?: boolean;
    normalFaceCount: number;
    floorHoleRimY?: number;
    floorHoleBottomY?: number;
    lightSw: number;
    lightSe: number;
    lightNe: number;
    lightNw: number;
    blendUnderlayHslSw: number;
    blendUnderlayHslSe: number;
    blendUnderlayHslNe: number;
    blendUnderlayHslNw: number;
    overlayHsl: number;
    overlayMinimapHsl: number;
    underlayRgb: number;
    overlayRgb: number;
    underlayHslSw: number;
    underlayHslSe: number;
    underlayHslNe: number;
    underlayHslNw: number;
    overlayHslSw: number;
    overlayHslSe: number;
    overlayHslNe: number;
    overlayHslNw: number;
    overlayMinimapHslSw: number;
    overlayMinimapHslSe: number;
    overlayMinimapHslNe: number;
    overlayMinimapHslNw: number;
    faces: FaceLike[];
    hiddenFaces: FaceLike[];
}

interface WallLike extends SceneLocLike {
    entity0?: unknown;
    entity1?: unknown;
}

interface WallDecorationLike extends SceneLocLike {
    entity0: unknown;
    entity1?: unknown;
    offsetX: number;
    offsetY: number;
}

interface SceneTileLike {
    originalLevel: number;
    level: number;
    x: number;
    y: number;
    minLevel: number;
    isBridgeSurface?: boolean;
    skipRender?: boolean;
    waterFillsFloorHole?: boolean;
    linkedBelow?: SceneTileLike;
    tileModel?: SceneTileModelLike;
    floorDecoration?: SceneLocLike;
    wall?: WallLike;
    wallDecoration?: WallDecorationLike;
    locs: LocLike[];
}

interface SceneLike {
    levels: number;
    sizeX: number;
    sizeY: number;
    tiles: SceneTileLike[][][][];
    bridgeReplicas: (SceneTileLike | undefined)[][][];
    collisionMaps: { flags: Int32Array }[];
    tileHeights: Int32Array[][][];
    tileRenderFlags: Uint8Array[][][];
    tileUnderlays: Uint16Array[][][];
    tileOverlays: Int16Array[][][];
    tileShapes: Uint8Array[][][];
    tileRotations: Uint8Array[][][];
}

interface SceneBuilderLike {
    buildScene(
        baseX: number, baseY: number, sizeX: number, sizeY: number,
        smooth: boolean, locLoadType: number,
    ): SceneLike;
}

interface Original {
    builder: SceneBuilderLike;
    LocLoadType: { NO_MODELS: number };
    LocEntity: new (...args: never[]) => LocEntityLike;
    Model: new () => unknown;
    ModelData: new () => unknown;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);

    interface CacheInfoLike {
        name: string;
        game: string;
        environment: string;
        revision: number;
        timestamp: string;
        size: number;
    }
    const infos = JSON.parse(
        await readFile(path.join(tspsDir(), "server/caches/caches.json"), "utf8"),
    ) as CacheInfoLike[];
    const name = path.basename(dir);
    const info = infos.find((c) => c.name === name) ?? infos[infos.length - 1];

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const n of names) {
        const buf = await readFile(path.join(dir, n));
        files.set(n, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const xteasRaw = JSON.parse(await readFile(path.join(dir, "keys.json"), "utf8")) as Record<string, number[]>;
    const xteas = new Map<number, number[]>(Object.entries(xteasRaw).map(([k, v]) => [parseInt(k), v]));

    const cacheFilesMod = (await importFrom("rs/cache/CacheFiles.ts")) as {
        CacheFiles: new (files: Map<string, ArrayBuffer>) => unknown;
    };
    const cacheSystemMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: {
            fromFiles(info: CacheInfoLike, files: unknown): unknown;
        };
    };
    const factoryMod = (await importFrom("rs/cache/loader/CacheLoaderFactory.ts")) as {
        getCacheLoaderFactory(info: CacheInfoLike, system: unknown): {
            getLocTypeLoader(): unknown;
            getTextureLoader(): unknown;
            getModelLoader(): unknown;
            getSeqTypeLoader(): unknown;
            getSeqFrameLoader(): unknown;
            getSkeletalSeqLoader(): unknown;
            getMapFileLoader(): unknown;
            getUnderlayTypeLoader(): unknown;
            getOverlayTypeLoader(): unknown;
        };
    };
    const locModelLoaderMod = (await importFrom("rs/config/loctype/LocModelLoader.ts")) as {
        LocModelLoader: new (
            locTypeLoader: unknown, modelLoader: unknown, textureLoader: unknown,
            seqTypeLoader: unknown, seqFrameLoader: unknown, skeletalSeqLoader: unknown,
        ) => unknown;
    };
    const sceneBuilderMod = (await importFrom("rs/scene/SceneBuilder.ts")) as {
        SceneBuilder: new (
            info: CacheInfoLike, mapFileLoader: unknown, underlay: unknown, overlay: unknown,
            locTypes: unknown, locModels: unknown, xteas: Map<number, number[]>,
        ) => SceneBuilderLike;
        LocLoadType: { NO_MODELS: number };
    };
    const locEntityMod = (await importFrom("rs/scene/entity/LocEntity.ts")) as {
        LocEntity: Original["LocEntity"];
    };
    const modelMod = (await importFrom("rs/model/Model.ts")) as { Model: Original["Model"] };
    const modelDataMod = (await importFrom("rs/model/ModelData.ts")) as { ModelData: Original["ModelData"] };

    const cacheSystem = cacheSystemMod.CacheSystem.fromFiles(info, new cacheFilesMod.CacheFiles(files));
    const factory = factoryMod.getCacheLoaderFactory(info, cacheSystem);
    const locTypeLoader = factory.getLocTypeLoader();
    const textureLoader = factory.getTextureLoader();
    const locModelLoader = new locModelLoaderMod.LocModelLoader(
        locTypeLoader,
        factory.getModelLoader(),
        textureLoader,
        factory.getSeqTypeLoader(),
        factory.getSeqFrameLoader(),
        factory.getSkeletalSeqLoader(),
    );
    const builder = new sceneBuilderMod.SceneBuilder(
        info,
        factory.getMapFileLoader(),
        factory.getUnderlayTypeLoader(),
        factory.getOverlayTypeLoader(),
        locTypeLoader,
        locModelLoader,
        xteas,
    );
    return {
        builder,
        LocLoadType: sceneBuilderMod.LocLoadType,
        LocEntity: locEntityMod.LocEntity,
        Model: modelMod.Model,
        ModelData: modelDataMod.ModelData,
    };
}

function entityKind(orig: Original, entity: unknown): number {
    if (entity === undefined || entity === null) return 3;
    if (entity instanceof orig.Model) return 0;
    if (entity instanceof orig.ModelData) return 1;
    if (entity instanceof orig.LocEntity) return 2;
    return 4;
}

function writeEntity(w: Writer, orig: Original, label: string, entity: unknown): void {
    const kind = entityKind(orig, entity);
    w.i32(`${label}Kind`, kind);
    if (kind === 2) {
        const e = entity as LocEntityLike;
        w.i32(`${label}Id`, e.id)
            .i32(`${label}Type`, e.type)
            .i32(`${label}Rotation`, e.rotation)
            .i32(`${label}Level`, e.level)
            .i32(`${label}TileX`, e.tileX)
            .i32(`${label}TileY`, e.tileY)
            .i32(`${label}SeqId`, e.seqId)
            .u8(`${label}SeqRandomStart`, e.seqRandomStart ? 1 : 0)
            .u8(`${label}SeqOverridePresent`, e.seqOverride === undefined ? 0 : 1)
            .i32(`${label}SeqOverride`, e.seqOverride ?? 0)
            .u8(`${label}SeqRandomStartOverridePresent`, e.seqRandomStartOverride === undefined ? 0 : 1)
            .u8(`${label}SeqRandomStartOverride`, e.seqRandomStartOverride ? 1 : 0);
    }
}

function writeFace(w: Writer, face: FaceLike, label: string): void {
    w.u8(`${label}IsOverlay`, face.isOverlay ? 1 : 0)
        .u8(`${label}WaterFillsGap`, face.waterFillsGap ? 1 : 0);
    for (let i = 0; i < face.vertices.length; i++) {
        const v = face.vertices[i];
        w.i32(`${label}V${i}X`, v.x)
            .i32(`${label}V${i}Y`, v.y)
            .i32(`${label}V${i}Z`, v.z)
            .i32(`${label}V${i}Hsl`, v.hsl)
            .f64(`${label}V${i}U`, v.u)
            .f64(`${label}V${i}V`, v.v)
            .i32(`${label}V${i}TextureId`, v.textureId);
    }
}

function writeSceneLocFields(w: Writer, prefix: string, loc: SceneLocLike): void {
    w.i64(`${prefix}Tag`, loc.tag)
        .i32(`${prefix}Flags`, loc.flags)
        .i32(`${prefix}X`, loc.x)
        .i32(`${prefix}Y`, loc.y)
        .i32(`${prefix}Height`, loc.height);
}

function recordFor(orig: Original, mapX: number, mapY: number): GoldenEntry {
    const scene = orig.builder.buildScene(mapX * 64, mapY * 64, 64, 64, true, orig.LocLoadType.NO_MODELS);
    const w = new Writer()
        .i32("mapX", mapX)
        .i32("mapY", mapY)
        .i32("sizeX", scene.sizeX)
        .i32("sizeY", scene.sizeY)
        .i32("levels", scene.levels);

    for (let level = 0; level < scene.levels; level++) {
        for (let x = 0; x < scene.sizeX; x++) w.i32s("heights", scene.tileHeights[level][x]);
        for (let x = 0; x < scene.sizeX; x++) w.i32s("renderFlags", scene.tileRenderFlags[level][x]);
        for (let x = 0; x < scene.sizeX; x++) w.i32s("underlays", scene.tileUnderlays[level][x]);
        for (let x = 0; x < scene.sizeX; x++) w.i32s("overlays", scene.tileOverlays[level][x]);
        for (let x = 0; x < scene.sizeX; x++) w.i32s("shapes", scene.tileShapes[level][x]);
        for (let x = 0; x < scene.sizeX; x++) w.i32s("rotations", scene.tileRotations[level][x]);

        const collision = scene.collisionMaps[level].flags;
        for (let x = 0; x < scene.sizeX; x++) {
            const col: number[] = [];
            for (let y = 0; y < scene.sizeY; y++) col.push(collision[x + y * scene.sizeX]);
            w.i32s("collision", col);
        }

        for (let x = 0; x < scene.sizeX; x++) {
            for (let y = 0; y < scene.sizeY; y++) {
                const tile = scene.tiles[level][x][y] as SceneTileLike | undefined;
                w.u8("tilePresent", tile ? 1 : 0);
                if (!tile) continue;
                w.i32("tileOriginalLevel", tile.originalLevel)
                    .i32("tileLevel", tile.level)
                    .i32("tileX", tile.x)
                    .i32("tileY", tile.y)
                    .i32("tileMinLevel", tile.minLevel)
                    .u8("tileIsBridgeSurface", tile.isBridgeSurface ? 1 : 0)
                    .u8("tileSkipRender", tile.skipRender ? 1 : 0)
                    .u8("tileWaterFillsFloorHole", tile.waterFillsFloorHole ? 1 : 0)
                    .u8("tileLinkedBelow", tile.linkedBelow ? 1 : 0);

                const tm = tile.tileModel;
                w.u8("tileModelPresent", tm ? 1 : 0);
                if (tm) {
                    w.i32("modelShape", tm.shape)
                        .i32("modelRotation", tm.rotation)
                        .i32("modelTextureId", tm.textureId)
                        .i32("modelUnderlayId", tm.underlayId)
                        .i32("modelOverlayId", tm.overlayId)
                        .i32("modelVertexCount", tm.vertexCount)
                        .u8("modelHasInvalidFaceColor", tm.hasInvalidFaceColor ? 1 : 0)
                        .u8("modelIsFloorHole", tm.isFloorHole ? 1 : 0)
                        .i32("modelNormalFaceCount", tm.normalFaceCount)
                        .i32("modelFloorHoleRimY", tm.floorHoleRimY ?? NO_SENTINEL)
                        .i32("modelFloorHoleBottomY", tm.floorHoleBottomY ?? NO_SENTINEL)
                        .i32("modelLightSw", tm.lightSw)
                        .i32("modelLightSe", tm.lightSe)
                        .i32("modelLightNe", tm.lightNe)
                        .i32("modelLightNw", tm.lightNw)
                        .i32("modelBlendUnderlayHslSw", tm.blendUnderlayHslSw)
                        .i32("modelBlendUnderlayHslSe", tm.blendUnderlayHslSe)
                        .i32("modelBlendUnderlayHslNe", tm.blendUnderlayHslNe)
                        .i32("modelBlendUnderlayHslNw", tm.blendUnderlayHslNw)
                        .i32("modelOverlayHsl", tm.overlayHsl)
                        .i32("modelOverlayMinimapHsl", tm.overlayMinimapHsl)
                        .i32("modelUnderlayRgb", tm.underlayRgb)
                        .i32("modelOverlayRgb", tm.overlayRgb)
                        .i32("modelUnderlayHslSw", tm.underlayHslSw)
                        .i32("modelUnderlayHslSe", tm.underlayHslSe)
                        .i32("modelUnderlayHslNe", tm.underlayHslNe)
                        .i32("modelUnderlayHslNw", tm.underlayHslNw)
                        .i32("modelOverlayHslSw", tm.overlayHslSw)
                        .i32("modelOverlayHslSe", tm.overlayHslSe)
                        .i32("modelOverlayHslNe", tm.overlayHslNe)
                        .i32("modelOverlayHslNw", tm.overlayHslNw)
                        .i32("modelOverlayMinimapHslSw", tm.overlayMinimapHslSw)
                        .i32("modelOverlayMinimapHslSe", tm.overlayMinimapHslSe)
                        .i32("modelOverlayMinimapHslNe", tm.overlayMinimapHslNe)
                        .i32("modelOverlayMinimapHslNw", tm.overlayMinimapHslNw)
                        .i32("modelFaceCount", tm.faces.length)
                        .i32("modelHiddenFaceCount", tm.hiddenFaces.length);
                    for (const face of tm.faces) writeFace(w, face, "face");
                    for (const face of tm.hiddenFaces) writeFace(w, face, "hiddenFace");
                }

                const fd = tile.floorDecoration;
                w.u8("floorDecorationPresent", fd ? 1 : 0);
                if (fd) {
                    writeSceneLocFields(w, "fd", fd);
                    writeEntity(w, orig, "fdEntity", fd.entity);
                }

                const wall = tile.wall;
                w.u8("wallPresent", wall ? 1 : 0);
                if (wall) {
                    writeSceneLocFields(w, "wall", wall);
                    writeEntity(w, orig, "wallEntity0", wall.entity0);
                    writeEntity(w, orig, "wallEntity1", wall.entity1);
                }

                const wd = tile.wallDecoration;
                w.u8("wallDecorationPresent", wd ? 1 : 0);
                if (wd) {
                    writeSceneLocFields(w, "wd", wd);
                    w.i32("wdOffsetX", wd.offsetX).i32("wdOffsetY", wd.offsetY);
                    writeEntity(w, orig, "wdEntity0", wd.entity0);
                    writeEntity(w, orig, "wdEntity1", wd.entity1);
                }

                w.i32("locCount", tile.locs.length);
                for (const loc of tile.locs) {
                    writeSceneLocFields(w, "loc", loc);
                    w.i32("locLevel", loc.level)
                        .i32("locRotation", loc.rotation)
                        .i32("locStartX", loc.startX)
                        .i32("locStartY", loc.startY)
                        .i32("locEndX", loc.endX)
                        .i32("locEndY", loc.endY);
                    writeEntity(w, orig, "locEntity", loc.entity);
                }
            }
        }

        for (let x = 0; x < scene.sizeX; x++) {
            for (let y = 0; y < scene.sizeY; y++) {
                const replica = scene.bridgeReplicas[level][x][y];
                w.u8("replicaPresent", replica ? 1 : 0);
                if (replica) {
                    w.i32("replicaLevel", replica.level)
                        .i32("replicaOriginalLevel", replica.originalLevel)
                        .i32("replicaMinLevel", replica.minLevel)
                        .i32("replicaLocCount", replica.locs.length);
                }
            }
        }
    }

    return { id: `${mapX}/${mapY}`, writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    return SQUARES.map(([mx, my]) => recordFor(orig, mx, my));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^(\d+)\/(\d+)$/.exec(id);
    if (!m) return undefined;
    const orig = await loadOriginal(cacheDir());
    return recordFor(orig, Number(m[1]), Number(m[2]));
}

const driver: GoldenDriver = { name: "scenes", generate, generateOne };
export default driver;
