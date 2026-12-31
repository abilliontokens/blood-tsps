// Golden "widgets": every decoded widget field per record, from the
// original WidgetLoader over the latest local cache. Record ids are the
// widget uid (decimal) plus "group/<groupId>" root records. Undefined
// becomes the same sentinel the Blood side uses (-1 / "" / empty, bools
// as u8). Field order must match pkg/tsps/golden/widgets_tests.blood.
//
// Original modules are loaded by runtime path (tspsDir()) like every
// golden driver: they live outside this package's import graph.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

type AnyWidget = Record<string, unknown>;

interface LoadedGroup {
    root?: AnyWidget;
    widgets: Map<number, AnyWidget>;
}

interface WidgetLoaderLike {
    getAvailableGroups(): number[];
    loadWidgetGroup(groupId: number): LoadedGroup | undefined;
}

const LISTENERS = [
    "onLoad", "onMouseOver", "onMouseLeave", "onTargetLeave", "onTargetEnter",
    "onVarTransmit", "onInvTransmit", "onStatTransmit", "onTimer", "onOp",
    "onMouseRepeat", "onClick", "onClickRepeat", "onRelease", "onHold",
    "onDrag", "onDragComplete", "onScroll",
];

const i32 = (v: unknown, fallback: number): number => (typeof v === "number" ? v | 0 : fallback);
const bool8 = (v: unknown): number => (v ? 1 : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const numArr = (v: unknown): number[] =>
    Array.isArray(v) || ArrayBuffer.isView(v)
        ? Array.from(v as ArrayLike<unknown>).map((x) => (typeof x === "number" ? x | 0 : 0))
        : [];
const joinArgs = (args: unknown): string => {
    if (!Array.isArray(args)) return "";
    return args
        .slice(1)
        .map((a) => (typeof a === "number" ? String(a) : typeof a === "string" ? a : "~"))
        .join("\u0001");
};
const scriptId = (args: unknown): number =>
    Array.isArray(args) && typeof args[0] === "number" ? args[0] | 0 : -1;

function recordFor(w: AnyWidget): GoldenEntry {
    const writer = new Writer()
        .i32("uid", i32(w.uid, -1))
        .i32("groupId", i32(w.groupId, -1))
        .i32("fileId", i32(w.fileId, -1))
        .i32("parentUid", i32(w.parentUid, -1))
        .i32("childIndex", i32(w.childIndex, -1))
        .i32("type", i32(w.type, 0))
        .i32("buttonType", i32(w.buttonType, 0))
        .u8("isIf3", bool8(w.isIf3))
        .i32("contentType", i32(w.contentType, 0))
        .i32("rawX", i32(w.rawX, 0))
        .i32("rawY", i32(w.rawY, 0))
        .i32("rawWidth", i32(w.rawWidth, 0))
        .i32("rawHeight", i32(w.rawHeight, 0))
        .i32("x", i32(w.x, 0))
        .i32("y", i32(w.y, 0))
        .i32("width", i32(w.width, 0))
        .i32("height", i32(w.height, 0))
        .i32("scrollX", i32(w.scrollX, 0))
        .i32("scrollY", i32(w.scrollY, 0))
        .i32("scrollWidth", i32(w.scrollWidth, 0))
        .i32("scrollHeight", i32(w.scrollHeight, 0))
        .i32("widthMode", i32(w.widthMode, 0))
        .i32("heightMode", i32(w.heightMode, 0))
        .i32("xPositionMode", i32(w.xPositionMode, 0))
        .i32("yPositionMode", i32(w.yPositionMode, 0))
        .u8("hidden", bool8(w.hidden ?? w.isHidden ?? false))
        .i32("cachedHidden", w.cachedHidden === undefined ? -1 : w.cachedHidden ? 1 : 0)
        .i32("opacity", i32(w.opacity, -1))
        .i32("transparency", i32(w.transparency, 0))
        .u8("filled", bool8(w.filled))
        .i32("textColor", i32(w.textColor, 0))
        .i32("color", i32(w.color, 0))
        .i32("color2", i32(w.color2, -1))
        .i32("mouseOverColor", i32(w.mouseOverColor, -1))
        .i32("mouseOverColor2", i32(w.mouseOverColor2, -1))
        .i32("fillMode", i32(w.fillMode, -1))
        .u8("lineDirection", bool8(w.lineDirection))
        .i32("lineWidth", i32(w.lineWidth, -1))
        .i32("borderType", i32(w.borderType, -1))
        .str("text", str(w.text))
        .str("text2", str(w.text2))
        .str("buttonText", str(w.buttonText))
        .str("dataText", str(w.dataText))
        .str("spellActionName", str(w.spellActionName))
        .str("spellTargetName", str(w.spellTargetName))
        .str("targetVerb", str(w.targetVerb))
        .i32("fontId", i32(w.fontId, -1))
        .i32("xTextAlignment", i32(w.xTextAlignment, -1))
        .i32("yTextAlignment", i32(w.yTextAlignment, -1))
        .i32("lineHeight", i32(w.lineHeight, -1))
        .u8("textShadowed", bool8(w.textShadowed))
        .i32("spriteId", i32(w.spriteId, -1))
        .i32("spriteId2", i32(w.spriteId2, -1))
        .i32("spriteAngle", i32(w.spriteAngle, -1))
        .u8("spriteTiling", bool8(w.spriteTiling))
        .u8("flippedV", bool8(w.flippedV))
        .u8("flippedH", bool8(w.flippedH))
        .i32("graphicShadow", i32(w.graphicShadow, -1))
        .i32("itemId", i32(w.itemId, -1))
        .i32("itemQuantity", i32(w.itemQuantity, -1))
        .i32s("itemIds", numArr(w.itemIds))
        .i32s("itemQuantities", numArr(w.itemQuantities))
        .i32("modelId", i32(w.modelId, -1))
        .i32("modelId2", i32(w.modelId2, -1))
        .i32("modelType", i32(w.modelType, -1))
        .i32("modelType2", i32(w.modelType2, -1))
        .i32("modelZoom", i32(w.modelZoom, -1))
        .i32("modelOffsetX", i32(w.modelOffsetX, -1))
        .i32("modelOffsetY", i32(w.modelOffsetY, -1))
        .i32("rotationX", i32(w.rotationX, -1))
        .i32("rotationY", i32(w.rotationY, -1))
        .i32("rotationZ", i32(w.rotationZ, -1))
        .i32("modelAngleX", i32(w.modelAngleX, -1))
        .i32("modelAngleY", i32(w.modelAngleY, -1))
        .i32("modelAngleZ", i32(w.modelAngleZ, -1))
        .i32("sequenceId", i32(w.sequenceId, -1))
        .i32("sequenceId2", i32(w.sequenceId2, -1))
        .i32("modelAnim", i32(w.modelAnim, -1))
        .u8("modelOrthog", bool8(w.modelOrthog))
        .i32("flags", i32(w.flags, 0))
        .i32("targetMask", i32(w.targetMask, -1))
        .u8("isScrollBar", bool8(w.isScrollBar))
        .i32("dragZoneSize", i32(w.dragZoneSize, -1))
        .i32("dragThreshold", i32(w.dragThreshold, -1))
        .u8("noClickThrough", bool8(w.noClickThrough))
        .str(
            "actions",
            Array.isArray(w.actions)
                ? w.actions.map((a: unknown) => (typeof a === "string" ? a : "")).join("\u0001")
                : "",
        )
        .i32("mouseOverRedirect", i32(w.mouseOverRedirect, -1));
    for (const name of LISTENERS) {
        const args = w[name];
        writer
            .u8(`${name}.present`, args ? 1 : 0)
            .i32(`${name}.scriptId`, scriptId(args))
            .str(`${name}.args`, joinArgs(args));
    }
    const flat: number[] = [];
    const instructions = Array.isArray(w.cs1Instructions) ? w.cs1Instructions : [];
    for (const instr of instructions) {
        for (const v of numArr(instr)) flat.push(v);
    }
    writer
        .i32s("varTransmitTriggers", numArr(w.varTransmitTriggers))
        .i32s("invTransmitTriggers", numArr(w.invTransmitTriggers))
        .i32s("statTransmitTriggers", numArr(w.statTransmitTriggers))
        .i32s("cs1Comparisons", numArr(w.cs1Comparisons))
        .i32s("cs1ComparisonValues", numArr(w.cs1ComparisonValues))
        .i32("cs1InstrCount", instructions.length)
        .i32s("cs1InstrFlat", flat)
        .u8("hasListener", bool8(w.hasListener))
        .u8("hasOriginalOnClick", bool8(w.__hasOriginalOnClick))
        .u8("hasOriginalOnOp", bool8(w.__hasOriginalOnOp))
        .u8("hasOriginalOnHold", bool8(w.__hasOriginalOnHold))
        .u8("hasOriginalOnRelease", bool8(w.__hasOriginalOnRelease));
    return { id: String(i32(w.uid, -1)), writer };
}

async function loadLoader(): Promise<WidgetLoaderLike> {
    const client = path.join(tspsDir(), "client");
    const loadUtil = (await import(
        pathToFileURL(path.join(client, "scripts/cache/load-util.ts")).href
    )) as {
        loadCacheList(infos: unknown): { latest: unknown };
        loadCacheInfos(): unknown;
        loadCache(info: unknown): { files: Map<string, ArrayBuffer> };
    };
    const cacheMod = (await import(
        pathToFileURL(path.join(client, "rs/cache/CacheSystem.ts")).href
    )) as { CacheSystem: { fromFiles(info: unknown, files: Map<string, ArrayBuffer>): unknown } };
    const loaderMod = (await import(
        pathToFileURL(path.join(client, "widgets/WidgetLoader.ts")).href
    )) as { WidgetLoader: new (cache: unknown) => WidgetLoaderLike };
    const cacheInfo = loadUtil.loadCacheList(loadUtil.loadCacheInfos()).latest;
    const cache = cacheMod.CacheSystem.fromFiles(cacheInfo, loadUtil.loadCache(cacheInfo).files);
    return new loaderMod.WidgetLoader(cache);
}

function groupRecord(groupId: number, loaded: LoadedGroup): GoldenEntry {
    return {
        id: `group/${groupId}`,
        writer: new Writer().i32("rootUid", loaded.root ? i32(loaded.root.uid, -1) : -1),
    };
}

async function generate(): Promise<GoldenEntry[]> {
    const loader = await loadLoader();
    const entries: GoldenEntry[] = [];
    for (const groupId of loader.getAvailableGroups()) {
        const loaded = loader.loadWidgetGroup(groupId);
        if (!loaded) continue;
        entries.push(groupRecord(groupId, loaded));
        for (const w of loaded.widgets.values()) entries.push(recordFor(w));
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const loader = await loadLoader();
    if (id.startsWith("group/")) {
        const groupId = Number(id.slice("group/".length));
        const loaded = loader.loadWidgetGroup(groupId);
        return loaded ? groupRecord(groupId, loaded) : undefined;
    }
    const uid = Number(id) | 0;
    const loaded = loader.loadWidgetGroup(uid >>> 16);
    const w = loaded?.widgets.get(uid);
    return w ? recordFor(w) : undefined;
}

const driver: GoldenDriver = { name: "widgets", generate, generateOne };
export default driver;
