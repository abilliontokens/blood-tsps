// Golden "mapsquares": full SdMapDataLoader builds for a few squares,
// written as the Blood worker result reads them (sections as bytes, draw
// ranges and CPU arrays inline). The Blood side mirrors this writer order
// field for field in staging/2.loader/pkg/tsps/golden/mapsquares_tests.blood.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

type AnyRecord = Record<string, any>;

const SQUARES: { mapX: number; mapY: number; farOnly: boolean }[] = [
    { mapX: 50, mapY: 50, farOnly: false },
    { mapX: 48, mapY: 52, farOnly: false },
    { mapX: 44, mapY: 50, farOnly: false },
    { mapX: 50, mapY: 50, farOnly: true },
];

function bytesOf(a: any): Uint8Array {
    return a ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(0);
}

function flattenGrid(grid: any[][] | undefined): Uint8Array {
    if (!grid) return new Uint8Array(0);
    const parts: Uint8Array[] = [];
    for (const level of grid) {
        if (!level) continue;
        for (const column of level) {
            if (column) parts.push(bytesOf(column));
        }
    }
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.byteLength;
    }
    return out;
}

function writeRanges(w: Writer, label: string, list: any[] | undefined): void {
    const ranges = list ?? [];
    w.i32(`${label}_count`, ranges.length);
    for (const range of ranges) {
        w.i32(`${label}_offset`, range[0] | 0);
        w.i32(`${label}_elements`, range[1] | 0);
        w.i32(`${label}_instances`, range[2] | 0);
        w.i32(`${label}_batch_key`, range.batchKey ?? -1);
        w.u8(`${label}_has_bounds`, range.bounds ? 1 : 0);
        w.f64s(`${label}_bounds`, range.bounds ?? []);
        w.u8(`${label}_has_chunk`, range.chunk ? 1 : 0);
        w.i32(`${label}_chunk_x`, range.chunk?.[0] ?? 0);
        w.i32(`${label}_chunk_z`, range.chunk?.[1] ?? 0);
        w.u8(`${label}_has_roof_tile`, range.roofTile ? 1 : 0);
        w.i32(`${label}_roof_x`, range.roofTile?.[0] ?? 0);
        w.i32(`${label}_roof_y`, range.roofTile?.[1] ?? 0);
    }
}

const GROUP_LISTS = ["", "Alpha", "Lod", "LodAlpha", "Interact", "InteractAlpha", "InteractLod", "InteractLodAlpha"] as const;

function writeGroup(w: Writer, label: string, group: AnyRecord): void {
    w.i32(`${label}_vertex_stride`, group.vertexStride ?? 0);
    w.bytes(`${label}_vertices`, bytesOf(group.vertices));
    w.i32s(`${label}_indices`, Array.from(group.indices ?? [], (v: number) => v | 0));
    const texKeys = [
        "modelTextureData", "modelTextureDataAlpha", "modelTextureDataLod", "modelTextureDataLodAlpha",
        "modelTextureDataInteract", "modelTextureDataInteractAlpha", "modelTextureDataInteractLod", "modelTextureDataInteractLodAlpha",
    ];
    for (const key of texKeys) {
        w.bytes(`${label}_${key}`, bytesOf(group[key]));
    }
    for (const suffix of GROUP_LISTS) {
        writeRanges(w, `${label}_draw_ranges${suffix}`, group[`drawRanges${suffix}`]);
    }
    for (const suffix of GROUP_LISTS) {
        w.bytes(`${label}_draw_ranges${suffix}_planes`, bytesOf(group[`drawRanges${suffix}Planes`]));
    }
}

function writeIcons(w: Writer, label: string, levels: any[] | undefined): void {
    const levelsList = levels ?? [];
    w.i32(`${label}_levels`, levelsList.length);
    for (const icons of levelsList) {
        const list = icons ?? [];
        w.i32(`${label}_count`, list.length);
        for (const icon of list) {
            w.i32(`${label}_local_x`, icon.localX | 0);
            w.i32(`${label}_local_y`, icon.localY | 0);
            w.i32(`${label}_element_id`, icon.elementId | 0);
            w.i32(`${label}_category`, icon.category | 0);
            w.i32(`${label}_sprite_id`, icon.spriteId | 0);
            w.u8(`${label}_has_world_map_visible`, icon.worldMapVisible === undefined ? 0 : 1);
            w.u8(`${label}_world_map_visible`, icon.worldMapVisible ? 1 : 0);
            w.u8(`${label}_has_name`, icon.name === undefined ? 0 : 1);
            w.str(`${label}_name`, icon.name ?? "");
            for (const key of ["textColor", "textSize", "horizontalAlignment", "verticalAlignment", "sourcePlane", "sourceX", "sourceY", "displayPlane", "displayX", "displayY"] as const) {
                w.u8(`${label}_has_${key}`, icon[key] === undefined ? 0 : 1);
                w.i32(`${label}_${key}`, icon[key] ?? 0);
            }
        }
    }
}

function recordFor(data: AnyRecord, square: { mapX: number; mapY: number; farOnly: boolean }): GoldenEntry {
    const w = new Writer();
    w.i32("map_x", data.mapX | 0);
    w.i32("map_y", data.mapY | 0);
    w.u8("far_only", data.farOnly ? 1 : 0);
    w.u8("door_only", data.doorOnly ? 1 : 0);
    w.u8("loc_only", data.locOnly ? 1 : 0);
    w.i32("border_size", data.borderSize | 0);
    w.i32("height_map_size", data.heightMapSize | 0);
    writeGroup(w, "terrain", data);
    writeGroup(w, "loc", data.loc);
    // The door group lives at the top level of SdMapData, not nested.
    const door = {
        vertexStride: data.vertexStride,
        vertices: data.doorVertices,
        indices: data.doorIndices,
        modelTextureData: data.doorModelTextureData,
        modelTextureDataAlpha: data.doorModelTextureDataAlpha,
        modelTextureDataLod: data.doorModelTextureDataLod,
        modelTextureDataLodAlpha: data.doorModelTextureDataLodAlpha,
        modelTextureDataInteract: data.doorModelTextureDataInteract,
        modelTextureDataInteractAlpha: data.doorModelTextureDataInteractAlpha,
        modelTextureDataInteractLod: data.doorModelTextureDataInteractLod,
        modelTextureDataInteractLodAlpha: data.doorModelTextureDataInteractLodAlpha,
        drawRanges: data.doorDrawRanges,
        drawRangesAlpha: data.doorDrawRangesAlpha,
        drawRangesPlanes: data.doorDrawRangesPlanes,
        drawRangesAlphaPlanes: data.doorDrawRangesAlphaPlanes,
        drawRangesLod: data.doorDrawRangesLod,
        drawRangesLodAlpha: data.doorDrawRangesLodAlpha,
        drawRangesLodPlanes: data.doorDrawRangesLodPlanes,
        drawRangesLodAlphaPlanes: data.doorDrawRangesLodAlphaPlanes,
        drawRangesInteract: data.doorDrawRangesInteract,
        drawRangesInteractAlpha: data.doorDrawRangesInteractAlpha,
        drawRangesInteractPlanes: data.doorDrawRangesInteractPlanes,
        drawRangesInteractAlphaPlanes: data.doorDrawRangesInteractAlphaPlanes,
        drawRangesInteractLod: data.doorDrawRangesInteractLod,
        drawRangesInteractLodAlpha: data.doorDrawRangesInteractLodAlpha,
        drawRangesInteractLodPlanes: data.doorDrawRangesInteractLodPlanes,
        drawRangesInteractLodAlphaPlanes: data.doorDrawRangesInteractLodAlphaPlanes,
    };
    writeGroup(w, "door", door);
    w.bytes("npc_vertices", bytesOf(data.npcVertices));
    w.i32s("npc_indices", Array.from(data.npcIndices ?? [], (v: number) => v | 0));
    w.bytes("height_map", bytesOf(data.heightMapTextureData));
    w.bytes("water_mask", bytesOf(data.waterMaskTextureData));
    w.i32s("pick_offsets", Array.from(data.terrainPickTileOffsets ?? [], (v: number) => v | 0));
    w.f32s("pick_vertices", Array.from(data.terrainPickVertices ?? []));
    w.bytes("pick_planes", bytesOf(data.terrainPickPlanes));
    w.bytes("tile_render_flags", flattenGrid(data.tileRenderFlags));
    w.bytes("bridge_surface_flags", flattenGrid(data.bridgeSurfaceFlags));
    w.bytes("obj_surface_heights", flattenGrid(data.objSurfaceHeights));
    w.bytes("tile_overlays", flattenGrid(data.tileOverlays));
    const collisions = data.collisionDatas ?? [];
    w.i32("collision_levels", collisions.length);
    for (const collision of collisions) {
        w.i32("collision_size_x", collision.sizeX | 0);
        w.i32("collision_size_y", collision.sizeY | 0);
        w.i32s("collision_flags", Array.from(collision.flags ?? [], (v: number) => v | 0));
    }
    const minimapTerrain = data.minimapTerrain ?? [];
    w.i32("minimap_terrain_levels", minimapTerrain.length);
    for (const plane of minimapTerrain) {
        w.u8("minimap_terrain_present", plane ? 1 : 0);
        w.i32s("minimap_terrain", plane ? Array.from(plane, (v: number) => v | 0) : []);
    }
    const placements = data.minimapPlacements ?? [];
    w.i32("minimap_placement_levels", placements.length);
    for (const entry of placements) {
        w.bytes("minimap_walls", bytesOf(entry?.walls));
        w.bytes("minimap_sprites", bytesOf(entry?.sprites));
    }
    writeIcons(w, "minimap_icons", data.minimapIcons);
    writeIcons(w, "world_map_icons", data.worldMapIcons);
    const animated = data.locsAnimated ?? [];
    w.i32("locs_animated_count", animated.length);
    for (const loc of animated) {
        w.i32("loc_anim_draw_range_index", loc.drawRangeIndex | 0);
        w.i32("loc_anim_draw_range_alpha_index", loc.drawRangeAlphaIndex | 0);
        w.i32("loc_anim_draw_range_lod_index", loc.drawRangeLodIndex | 0);
        w.i32("loc_anim_draw_range_lod_alpha_index", loc.drawRangeLodAlphaIndex | 0);
        w.i32("loc_anim_draw_range_interact_index", loc.drawRangeInteractIndex | 0);
        w.i32("loc_anim_draw_range_interact_alpha_index", loc.drawRangeInteractAlphaIndex | 0);
        w.i32("loc_anim_draw_range_interact_lod_index", loc.drawRangeInteractLodIndex | 0);
        w.i32("loc_anim_draw_range_interact_lod_alpha_index", loc.drawRangeInteractLodAlphaIndex | 0);
        w.i32("loc_anim_seq_id", loc.seqId | 0);
        w.u8("loc_anim_random_start", loc.randomStart ? 1 : 0);
        w.i32("loc_anim_loc_id", loc.locId | 0);
        w.i32("loc_anim_x", loc.x | 0);
        w.i32("loc_anim_y", loc.y | 0);
        w.i32("loc_anim_level", loc.level | 0);
        w.i32("loc_anim_rotation", loc.rotation | 0);
        writeRanges(w, "loc_anim_frames", loc.anim?.frames);
        w.i32("loc_anim_frames_alpha_count", loc.anim?.framesAlpha ? loc.anim.framesAlpha.length : -1);
        if (loc.anim?.framesAlpha) writeRanges(w, "loc_anim_frames_alpha", loc.anim.framesAlpha);
    }
    const npcs = data.npcs ?? [];
    w.i32("npcs_count", npcs.length);
    for (const npc of npcs) {
        w.i32("npc_id", npc.id | 0);
        w.i32("npc_tile_x", npc.tileX | 0);
        w.i32("npc_tile_y", npc.tileY | 0);
        w.i32("npc_level", npc.level | 0);
    }
    const textures = data.loadedTextures ? [...data.loadedTextures.entries()] : [];
    w.i32("loaded_textures_count", textures.length);
    for (const [id, pixels] of textures) {
        w.i32("loaded_texture_id", id | 0);
        w.bytes("loaded_texture_pixels", bytesOf(pixels));
    }
    const presence = data.tilePresenceByLevel ?? [];
    w.i32("csr_levels", presence.length);
    for (let level = 0; level < presence.length; level++) {
        w.bytes("csr_presence", bytesOf(presence[level]));
        w.i32s("csr_offsets", Array.from(data.tileLocOffsetsByLevel?.[level] ?? [], (v: number) => v | 0));
        w.i32s("csr_ids", Array.from(data.tileLocIdsByLevel?.[level] ?? [], (v: number) => v | 0));
        w.bytes("csr_type_rots", bytesOf(data.tileLocTypeRotByLevel?.[level]));
    }
    const id = `${square.mapX},${square.mapY}${square.farOnly ? ",far" : ""}`;
    return { id, writer: w };
}

async function loadState(): Promise<{ loader: any; state: any }> {
    const client = path.join(tspsDir(), "client");
    const imp = async (rel: string) => import(pathToFileURL(path.join(client, rel)).href);
    const loaderMod = await imp("render/loader/SdMapDataLoader.ts");
    const builderMod = await imp("rs/scene/SceneBuilder.ts");
    const cacheSystemMod = await imp("rs/cache/CacheSystem.ts");
    const factoryMod = await imp("rs/cache/loader/CacheLoaderFactory.ts");
    const locModelMod = await imp("rs/config/loctype/LocModelLoader.ts");
    const npcModelMod = await imp("rs/config/npctype/NpcModelLoader.ts");
    const varManagerMod = await imp("rs/config/vartype/VarManager.ts");
    const minimapMod = await imp("rs/map/MinimapImageRenderer.ts");
    const loadUtil = await imp("scripts/cache/load-util.ts");

    const info = loadUtil.loadCacheList(loadUtil.loadCacheInfos()).latest;
    const cache = loadUtil.loadCache(info);
    const factory = factoryMod.getCacheLoaderFactory(info, cacheSystemMod.CacheSystem.fromFiles(info, cache.files));
    const locTypeLoader = factory.getLocTypeLoader();
    const varManager = new varManagerMod.VarManager(factory.getVarBitTypeLoader());
    const locModelLoader = new locModelMod.LocModelLoader(
        locTypeLoader, factory.getModelLoader(), factory.getTextureLoader(),
        factory.getSeqTypeLoader(), factory.getSeqFrameLoader(), factory.getSkeletalSeqLoader(),
    );
    const npcModelLoader = new npcModelMod.NpcModelLoader(
        factory.getNpcTypeLoader(), factory.getModelLoader(), factory.getTextureLoader(),
        factory.getSeqTypeLoader(), factory.getSeqFrameLoader(), factory.getSkeletalSeqLoader(),
        varManager, 0,
    );
    const sceneBuilder = new builderMod.SceneBuilder(
        info, factory.getMapFileLoader(), factory.getUnderlayTypeLoader(), factory.getOverlayTypeLoader(),
        locTypeLoader, locModelLoader, cache.xteas,
    );
    const state = {
        cache: { info, type: cache.type, files: cache.files, xteas: cache.xteas },
        cacheSystem: cacheSystemMod.CacheSystem.fromFiles(info, cache.files),
        locTypeLoader,
        npcTypeLoader: factory.getNpcTypeLoader(),
        basTypeLoader: factory.getBasTypeLoader(),
        textureLoader: factory.getTextureLoader(),
        seqFrameLoader: factory.getSeqFrameLoader(),
        skeletalSeqLoader: factory.getSkeletalSeqLoader(),
        locModelLoader,
        npcModelLoader,
        sceneBuilder,
        varManager,
        minimapImageRenderer: new minimapMod.MinimapImageRenderer(locTypeLoader, factory.getMapScenes()),
        npcInstances: [],
    };
    return { loader: new loaderMod.SdMapDataLoader(), state };
}

async function entriesFor(state: any, loader: any): Promise<GoldenEntry[]> {
    const entries: GoldenEntry[] = [];
    for (const square of SQUARES) {
        const input = {
            mapX: square.mapX,
            mapY: square.mapY,
            maxLevel: 3,
            loadNpcs: false,
            smoothTerrain: true,
            minimizeDrawCalls: false,
            loadedTextureIds: new Set<number>(),
            ...(square.farOnly ? { farOnly: true } : {}),
        };
        const { data } = await loader.load(state, input);
        if (!data) throw new Error(`no data for ${square.mapX},${square.mapY}${square.farOnly ? ",far" : ""}`);
        entries.push(recordFor(data, square));
    }
    return entries;
}

async function generate(): Promise<GoldenEntry[]> {
    const { loader, state } = await loadState();
    return entriesFor(state, loader);
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const { loader, state } = await loadState();
    const entries = await entriesFor(state, loader);
    return entries.find((e) => e.id === id);
}

const driver: GoldenDriver = { name: "mapsquares", generate, generateOne };
export default driver;
