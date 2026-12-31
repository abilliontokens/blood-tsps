// Shared loader/serialization for the 1.config-rest definition goldens.
// The original tree lives outside this repo at a runtime path (TSPS_DIR),
// so its modules cannot be statically imported here; dynamic import with
// loose shapes is the established golden pattern (see archives.ts/lib.ts).
// Each driver file (<kind>.ts) default-exports makeConfigDriver(...) with
// its archive and field writer; the Blood mirror is
// pkg/tsps/golden/config_rest_support_tests.blood. Field order is the
// schema: "error" u8 first (1 when the original decoder threw, fields are
// then the half-decoded object), then every decoded field in fixed order.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

export const INFO: any = {
    name: "osrs-243_2026-12-09",
    game: "oldschool",
    environment: "live",
    revision: 243,
    timestamp: "2026-12-09T12:15:05.785040Z",
    size: 0,
};

let systemPromise: Promise<any> | undefined;

async function loadSystem(): Promise<any> {
    if (!systemPromise) {
        systemPromise = (async () => {
            const client = path.join(tspsDir(), "client");
            const dir = cacheDir();
            const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
            const files = new Map<string, ArrayBuffer>();
            for (const name of names) {
                const buf = await readFile(path.join(dir, name));
                files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
            }
            const csMod = (await import(pathToFileURL(path.join(client, "rs/cache/CacheSystem.ts")).href)) as any;
            return csMod.CacheSystem.fromFiles(INFO, { files });
        })();
    }
    return systemPromise;
}

export async function originalModule(relPath: string): Promise<any> {
    const client = path.join(tspsDir(), "client");
    return import(pathToFileURL(path.join(client, relPath)).href);
}

export function bool(w: Writer, label: string, v: boolean): void {
    w.u8(label, v ? 1 : 0);
}

export function optStr(w: Writer, label: string, v: string | undefined): void {
    bool(w, `${label}_present`, v !== undefined);
    if (v !== undefined) w.str(label, v);
}

export function optI32s(w: Writer, label: string, v: number[] | undefined): void {
    bool(w, `${label}_present`, v !== undefined);
    if (v !== undefined) w.i32s(label, v);
}

export function paramsMap(w: Writer, label: string, v: Map<number, number | string> | undefined): void {
    bool(w, `${label}_present`, v !== undefined);
    if (v === undefined) return;
    w.i32(`${label}_count`, v.size);
    for (const [key, value] of v) {
        w.i32(`${label}_key`, key);
        if (typeof value === "string") {
            w.u8(`${label}_kind`, 1);
            w.str(`${label}_value`, value);
        } else {
            w.u8(`${label}_kind`, 0);
            w.i32(`${label}_value`, value | 0);
        }
    }
}

export function dbValues(w: Writer, label: string, values: any[]): void {
    w.i32(`${label}_count`, values.length);
    for (const value of values) {
        if (typeof value === "string") {
            w.u8(`${label}_kind`, 1);
            w.str(`${label}_value`, value);
        } else if (typeof value === "bigint") {
            w.u8(`${label}_kind`, 2);
            w.i64(`${label}_value`, value);
        } else {
            w.u8(`${label}_kind`, 0);
            w.i32(`${label}_value`, value | 0);
        }
    }
}

type WriteFn = (w: Writer, obj: any) => void;

/** Driver over one DAT2-configs/OSRS-configs archive decoded with Ctor. */
export function makeConfigDriver(name: string, archiveId: number, modulePath: string, exportName: string, indexId = 2): GoldenDriver {
    async function entriesFor(onlyId?: string): Promise<GoldenEntry[]> {
        const system = await loadSystem();
        const index = system.getIndex(indexId);
        const archive = index.getArchive(archiveId);
        const mod = await originalModule(modulePath);
        const Ctor = mod[exportName];
        const entries: GoldenEntry[] = [];
        for (const fileId of archive.fileIds as number[]) {
            if (onlyId !== undefined && String(fileId) !== onlyId) continue;
            const file = archive.getFile(fileId);
            const obj = new Ctor(fileId, INFO);
            let failed = false;
            try {
                obj.decode(file.getDataAsBuffer());
                obj.post();
            } catch {
                failed = true;
            }
            const w = new Writer();
            w.u8("error", failed ? 1 : 0);
            WRITERS[name](w, obj);
            entries.push({ id: String(fileId), writer: w });
        }
        return entries;
    }
    return {
        name,
        generate: () => entriesFor(),
        generateOne: async (id) => (await entriesFor(id))[0],
    };
}

/** Driver for the db loaders (plain functions, not Type subclasses). */
export function makeDbDriver(name: string, archiveId: number, write: WriteFn): GoldenDriver {
    async function entriesFor(onlyId?: string): Promise<GoldenEntry[]> {
        const system = await loadSystem();
        const archive = system.getIndex(2).getArchive(archiveId);
        const loaderMod = await originalModule(
            name === "dbrows" ? "rs/config/db/DbRowLoader.ts" : "rs/config/db/DbTableLoader.ts",
        );
        const load = name === "dbrows" ? loaderMod.loadDbRow : loaderMod.loadDbTable;
        const entries: GoldenEntry[] = [];
        for (const fileId of archive.fileIds as number[]) {
            if (onlyId !== undefined && String(fileId) !== onlyId) continue;
            let obj: any;
            let failed = false;
            try {
                obj = load(fileId, archive.getFile(fileId).getDataAsBuffer());
            } catch {
                failed = true;
                obj = { id: fileId };
            }
            const w = new Writer();
            w.u8("error", failed ? 1 : 0);
            write(w, obj);
            entries.push({ id: String(fileId), writer: w });
        }
        return entries;
    }
    return {
        name,
        generate: () => entriesFor(),
        generateOne: async (id) => (await entriesFor(id))[0],
    };
}

export const WRITERS: Record<string, WriteFn> = {
    bas(w, o) {
        for (const f of ["idleSeqId", "walkSeqId", "crawlSeqId", "crawlBackSeqId", "crawlLeftSeqId", "crawlRightSeqId", "runSeqId", "runBackSeqId", "runLeftSeqId", "runRightSeqId", "walkBackSeqId", "walkLeftSeqId", "walkRightSeqId", "idleLeftSeqId", "idleRightSeqId"]) {
            w.i32(f, o[f] | 0);
        }
        w.i32("yawAcceleration", o.yawAcceleration | 0);
        w.i32("yawMaxSpeed", o.yawMaxSpeed | 0);
        const mrt = o.modelRotateTranslate as number[][] | undefined;
        bool(w, "modelRotateTranslate_present", mrt !== undefined);
        if (mrt !== undefined) {
            w.i32("modelRotateTranslate_count", mrt.length);
            for (let i = 0; i < mrt.length; i++) {
                bool(w, "modelRotateTranslate_row_present", mrt[i] !== undefined);
                if (mrt[i] !== undefined) w.i32s("modelRotateTranslate_row", mrt[i]);
            }
        }
    },
    enums(w, o) {
        w.i32("id", o.id | 0);
        w.str("inputType", o.inputType ?? "");
        w.str("outputType", o.outputType ?? "");
        w.str("defaultString", o.defaultString ?? "null");
        w.i32("defaultInt", o.defaultInt | 0);
        w.i32("outputCount", o.outputCount | 0);
        w.i32s("keys", o.keys ?? []);
        optI32s(w, "intValues", o.intValues);
        bool(w, "stringValues_present", o.stringValues !== undefined);
        if (o.stringValues !== undefined) {
            w.i32("stringValues_count", o.stringValues.length);
            for (const s of o.stringValues) w.str("stringValue", s);
        }
    },
    overlays(w, o) {
        w.i32("id", o.id | 0);
        w.i32("primaryRgb", o.primaryRgb | 0);
        w.i32("textureId", o.textureId | 0);
        w.i32("secondaryTextureId", o.secondaryTextureId | 0);
        bool(w, "hideUnderlay", o.hideUnderlay === true);
        w.i32("secondaryRgb", o.secondaryRgb | 0);
        w.i32("hue", o.hue | 0);
        w.i32("saturation", o.saturation | 0);
        w.i32("lightness", o.lightness | 0);
        w.i32("hueBlend", o.hueBlend | 0);
        w.i32("hueMultiplier", o.hueMultiplier | 0);
        w.i32("secondaryHue", o.secondaryHue | 0);
        w.i32("secondarySaturation", o.secondarySaturation | 0);
        w.i32("secondaryLightness", o.secondaryLightness | 0);
        w.i32("textureSize", o.textureSize | 0);
        bool(w, "blockShadow", o.blockShadow === true);
        w.i32("textureBrightness", o.textureBrightness | 0);
        bool(w, "blendTexture", o.blendTexture === true);
        w.i32("underwaterColor", o.underwaterColor | 0);
        w.i32("waterOpacity", o.waterOpacity | 0);
        bool(w, "isOverlay", o.isOverlay === true);
        optStr(w, "name", o.name);
    },
    underlays(w, o) {
        w.i32("id", o.id | 0);
        w.i32("rgbColor", o.rgbColor | 0);
        w.i32("hue", o.hue | 0);
        w.i32("saturation", o.saturation | 0);
        w.i32("lightness", o.lightness | 0);
        w.i32("hueMultiplier", o.hueMultiplier | 0);
        bool(w, "isOverlay", o.isOverlay === true);
        w.i32("textureId", o.textureId | 0);
        w.i32("textureSize", o.textureSize | 0);
        bool(w, "blockShadow", o.blockShadow === true);
    },
    healthbars(w, o) {
        w.i32("id", o.id | 0);
        w.i32("int1", o.int1 | 0);
        w.i32("int2", o.int2 | 0);
        w.i32("int3", o.int3 | 0);
        w.i32("stepIncrement", o.stepIncrement | 0);
        w.i32("int5", o.int5 | 0);
        w.i32("frontSpriteId", o.frontSpriteId | 0);
        w.i32("backSpriteId", o.backSpriteId | 0);
        w.i32("width", o.width | 0);
        w.i32("widthPadding", o.widthPadding | 0);
    },
    hitsplats(w, o) {
        w.i32("id", o.id | 0);
        w.i32("fontId", o.fontId | 0);
        w.i32("textColor", o.textColor | 0);
        w.str("textPattern", o.textPattern ?? "");
        w.i32("leftSpriteId", o.leftSpriteId | 0);
        w.i32("leftSpriteId2", o.leftSpriteId2 | 0);
        w.i32("middleSpriteId", o.middleSpriteId | 0);
        w.i32("rightSpriteId", o.rightSpriteId | 0);
        w.i32("iconSpriteId", o.iconSpriteId | 0);
        w.i32("xOffset", o.xOffset | 0);
        w.i32("yOffset", o.yOffset | 0);
        w.i32("textOffsetY", o.textOffsetY | 0);
        w.i32("displayCycles", o.displayCycles | 0);
        w.i32("fadeStartCycle", o.fadeStartCycle | 0);
        w.i32("compareType", o.compareType | 0);
        w.i32("varbitId", o.varbitId | 0);
        w.i32("varpId", o.varpId | 0);
        optI32s(w, "multihitsplats", o.multihitsplats);
    },
    idks(w, o) {
        w.i32("id", o.id | 0);
        w.i32("bodyPartId", o.bodyPartyId | 0);
        w.i32s("modelIds", o.modelIds ?? []);
        w.i32s("recolorFrom", o.recolorFrom ?? []);
        w.i32s("recolorTo", o.recolorTo ?? []);
        w.i32s("retextureFrom", o.retextureFrom ?? []);
        w.i32s("retextureTo", o.retextureTo ?? []);
        w.i32s("ifModelIds", o.ifModelIds ?? []);
        bool(w, "nonSelectable", o.nonSelectable === true);
    },
    invs(w, o) {
        w.i32("id", o.id | 0);
        w.i32("size", o.size | 0);
    },
    mapscenes(w, o) {
        w.i32("id", o.id | 0);
        w.i32("spriteId", o.spriteId | 0);
        w.i32("colorRgb", o.colorRgb | 0);
        bool(w, "enlarge", o.enlarge === true);
    },
    mapelements(w, o) {
        w.i32("id", o.id | 0);
        w.i32("spriteId", o.spriteId | 0);
        w.i32("hoverSpriteId", o.hoverSpriteId | 0);
        optStr(w, "name", o.name);
        w.i32("textColor", o.textColor | 0);
        w.i32("hoverTextColor", o.hoverTextColor | 0);
        w.i32("textSize", o.textSize | 0);
        w.i32("category", o.category | 0);
        optStr(w, "targetName", o.targetName);
        bool(w, "worldMapVisible", o.worldMapVisible === true);
        bool(w, "minimapVisible", o.minimapVisible === true);
        bool(w, "randomizePosition", o.randomizePosition === true);
        w.i32("horizontalAlignment", o.horizontalAlignment | 0);
        w.i32("verticalAlignment", o.verticalAlignment | 0);
        for (let i = 0; i < 5; i++) optStr(w, `op${i}`, o.ops?.[i]);
        paramsMap(w, "params", o.params);
    },
    params(w, o) {
        w.i32("id", o.id | 0);
        w.str("type", o.type ?? "");
        w.i32("defaultInt", o.defaultInt | 0);
        w.i64("defaultLong", BigInt(o.defaultLong ?? 0n));
        w.str("defaultString", o.defaultString ?? "");
        bool(w, "autoDisable", o.autoDisable === true);
    },
    seqs(w, o) {
        w.i32("id", o.id | 0);
        w.i32s("frameIds", o.frameIds ?? []);
        optI32s(w, "chatFrameIds", o.chatFrameIds);
        w.i32s("frameLengths", o.frameLengths ?? []);
        bool(w, "frameSoundOverrides_present", o.frameSoundOverrides !== undefined);
        if (o.frameSoundOverrides !== undefined) {
            w.i32("frameSoundOverrides_count", o.frameSoundOverrides.size);
            for (const [k, v] of o.frameSoundOverrides) {
                w.i32("frameSoundOverride_key", k | 0);
                w.i32("frameSoundOverride_value", v | 0);
            }
        }
        optI32s(w, "soundEffects", o.soundEffects);
        bool(w, "frameSounds_present", o.frameSounds !== undefined);
        if (o.frameSounds !== undefined) {
            w.i32("frameSounds_count", o.frameSounds.size);
            for (const [frame, sounds] of o.frameSounds) {
                w.i32("frameSound_frame", frame | 0);
                w.i32("frameSound_count", sounds.length);
                for (const s of sounds) {
                    w.i32("frameSound_id", s.id | 0);
                    w.i32("frameSound_loops", s.loops | 0);
                    w.i32("frameSound_location", s.location | 0);
                    bool(w, "frameSound_weight_present", s.weight !== undefined);
                    w.i32("frameSound_weight", s.weight ?? 0);
                    w.i32("frameSound_attenuation", s.attenuation | 0);
                }
            }
        }
        w.i32("frameStep", o.frameStep | 0);
        optI32s(w, "masks", o.masks);
        bool(w, "stretches", o.stretches === true);
        w.i32("forcedPriority", o.forcedPriority | 0);
        w.i32("leftHandItem", o.leftHandItem | 0);
        w.i32("rightHandItem", o.rightHandItem | 0);
        w.i32("maxLoops", o.maxLoops | 0);
        bool(w, "looping", o.looping === true);
        w.i32("precedenceAnimating", o.precedenceAnimating | 0);
        w.i32("priority", o.priority | 0);
        w.i32("replyMode", o.replyMode | 0);
        bool(w, "blendTable_present", o.blendTable !== undefined);
        if (o.blendTable !== undefined) {
            w.i32("blendTable_count", o.blendTable.length);
            for (const e of o.blendTable) {
                w.i32("blend_frame", e.frame | 0);
                w.i32("blend_interval", e.interval | 0);
            }
        }
        w.i32("cachedModelId", o.cachedModelId | 0);
        w.i32("skeletalId", o.skeletalId | 0);
        w.i32("skeletalStart", o.skeletalStart | 0);
        w.i32("skeletalEnd", o.skeletalEnd | 0);
        bool(w, "skeletalMasks_present", o.skeletalMasks !== undefined);
        if (o.skeletalMasks !== undefined) {
            w.i32("skeletalMasks_count", o.skeletalMasks.length);
            for (const mm of o.skeletalMasks) bool(w, "skeletalMask", mm === true);
        }
        w.i32("verticalOffset", o.verticalOffset | 0);
        bool(w, "op14", o.op14 === true);
        bool(w, "crossWorldSound", o.crossWorldSound === true);
    },
    spotanims(w, o) {
        w.i32("id", o.id | 0);
        w.i32("modelId", o.modelId | 0);
        w.i32("sequenceId", o.sequenceId | 0);
        w.i32s("recolorFrom", o.recolorFrom ?? []);
        w.i32s("recolorTo", o.recolorTo ?? []);
        w.i32s("retextureFrom", o.retextureFrom ?? []);
        w.i32s("retextureTo", o.retextureTo ?? []);
        w.i32("widthScale", o.widthScale | 0);
        w.i32("heightScale", o.heightScale | 0);
        w.i32("orientation", o.orientation | 0);
        w.i32("ambient", o.ambient | 0);
        w.i32("contrast", o.contrast | 0);
        bool(w, "clickable", o.clickable === true);
    },
    structs(w, o) {
        w.i32("id", o.id | 0);
        paramsMap(w, "params", o.params);
    },
    varcints(w, o) {
        w.i32("id", o.id | 0);
        bool(w, "persist", o.persist === true);
        w.i32("arrayType", o.arrayType | 0);
    },
    varbits(w, o) {
        w.i32("id", o.id | 0);
        w.i32("baseVar", o.baseVar ?? -1);
        w.i32("startBit", o.startBit ?? 0);
        w.i32("endBit", o.endBit ?? 0);
    },
    worldentities(w, o) {
        w.i32("id", o.id | 0);
        w.i32("basePlane", o.basePlane | 0);
        w.i32("baseXOffset", o.baseXOffset | 0);
        w.i32("baseYOffset", o.baseYOffset | 0);
        w.i32("boundsX", o.boundsX | 0);
        w.i32("boundsY", o.boundsY | 0);
        w.i32("boundsWidth", o.boundsWidth | 0);
        w.i32("boundsHeight", o.boundsHeight | 0);
        w.str("name", o.name ?? "null");
        bool(w, "isInteractable", o.isInteractable === true);
        for (let i = 0; i < 5; i++) optStr(w, `action${i}`, o.actions?.[i] ?? undefined);
        w.i32("idleAnimationId", o.idleAnimationId | 0);
        w.i32("spriteId", o.spriteId | 0);
        w.i32("sceneTintHsl", o.sceneTintHsl | 0);
        w.i32("picking", o.picking | 0);
        w.i32("interaction", o.interaction | 0);
        bool(w, "flattenOnOwnBoatOverlap", o.flattenOnOwnBoatOverlap === true);
    },
};

export function writeDbRow(w: Writer, o: any): void {
    w.i32("id", o.id | 0);
    w.i32("tableId", o.tableId ?? -1);
    const cols: Map<number, any> = o.columns ?? new Map();
    w.i32("column_count", cols.size);
    for (const [columnId, set] of cols) {
        w.i32("column_id", columnId | 0);
        w.i32s("column_types", set.types ?? []);
        dbValues(w, "column_values", set.values ?? []);
    }
}

export function writeDbTable(w: Writer, o: any): void {
    w.i32("id", o.id | 0);
    const cols: Map<number, any> = o.columns ?? new Map();
    w.i32("column_count", cols.size);
    for (const [columnId, def] of cols) {
        w.i32("column_id", columnId | 0);
        w.i32s("column_types", def.types ?? []);
        dbValues(w, "column_defaults", def.defaultValues ?? []);
    }
}

export function writeGraphicsDefaults(w: Writer, o: any): void {
    w.i32("id", o.id | 0);
    for (const f of ["compass", "mapEdge", "mapScenes", "mapFunctions", "headIconsPk", "headIconsPrayer", "headIconsHint", "mapMarkers", "crosses", "mapDots", "scrollBars", "modIcons"]) {
        w.i32(f, o[f] | 0);
    }
    w.i32("heading0", o.headingIndicatorModels?.[0] | 0);
    w.i32("heading1", o.headingIndicatorModels?.[1] | 0);
    bool(w, "flamePalettes_present", o.flamePalettes !== undefined);
    if (o.flamePalettes !== undefined) {
        w.i32("flamePalettes_count", o.flamePalettes.length);
        for (const pal of o.flamePalettes) w.i32s("flamePalette", pal);
    }
}

/** Single-record driver (graphics defaults). */
export function makeGraphicsDefaultsDriver(): GoldenDriver {
    async function one(): Promise<GoldenEntry> {
        const system = await loadSystem();
        const mod = await originalModule("rs/config/defaults/GraphicsDefaults.ts");
        const defaults = mod.GraphicsDefaults.load(INFO, system);
        const w = new Writer();
        w.u8("error", 0);
        writeGraphicsDefaults(w, defaults);
        return { id: "3/0", writer: w };
    }
    return {
        name: "graphicsdefaults",
        generate: async () => [await one()],
        generateOne: async (id) => (id === "3/0" ? one() : undefined),
    };
}
