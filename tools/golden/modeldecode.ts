// Golden "modeldecode": for every archive in the models index (DAT2 index
// 7), the decoded fields of file 0 via the original ModelData.decode. One
// record per model id ("<id>"); the field order is the schema shared with
// pkg/tsps/golden/modeldecode_tests.blood. Fields the decode never sets
// (bounds, ambient/contrast) are not emitted; the normals present-flags
// capture their post-decode (absent) state.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

const MODEL_INDEX_ID = 7;

interface ModelLike {
    version: number;
    hdUvOrientation: number;
    height: number;
    verticesCount: number;
    usedVertexCount: number;
    faceCount: number;
    priority: number;
    textureFaceCount: number;
    isBoundsCalculated: boolean;
    verticesX: Int32Array;
    verticesY: Int32Array;
    verticesZ: Int32Array;
    contourVerticesY?: Int32Array;
    indices1: Int32Array;
    indices2: Int32Array;
    indices3: Int32Array;
    faceRenderTypes?: Int8Array;
    faceRenderPriorities?: Int8Array;
    faceAlphas?: Int8Array;
    textureCoords?: Int8Array;
    faceColors: Uint16Array;
    faceTextures?: Int16Array;
    vertexSkins?: Int32Array;
    faceSkins?: Int32Array;
    textureRenderTypes?: Int8Array;
    textureMappingP?: Int16Array;
    textureMappingM?: Int16Array;
    textureMappingN?: Int16Array;
    textureScaleX?: Int32Array;
    textureScaleY?: Int32Array;
    textureScaleZ?: Int32Array;
    textureRotation?: Int8Array;
    textureDirection?: Int8Array;
    textureSpeed?: Int32Array;
    textureTransU?: Int32Array;
    textureTransV?: Int32Array;
    vertexLabels?: Int32Array[];
    faceLabels?: Int32Array[];
    animMayaGroups?: Int32Array[];
    animMayaScales?: Int32Array[];
    normals?: unknown[];
    mergedNormals?: unknown[];
    faceNormals?: unknown[];
}

interface ArchiveReferenceLike {
    fileCount: number;
    lastFileId: number;
    fileIds: Int32Array;
    fileNameHashes?: Int32Array;
}

interface ReferenceTableLike {
    archiveIds: Int32Array;
    getArchiveReference(id: number): ArchiveReferenceLike | undefined;
}

interface ArchiveLike {
    getFile(id: number): { data: Int8Array } | undefined;
}

interface Original {
    readGroup(indexId: number, archiveId: number): Int8Array;
    ByteBuffer: new (data: Int8Array) => unknown;
    Container: { decode(buffer: never): { data: Int8Array } };
    ReferenceTable: { decode(buffer: never): ReferenceTableLike };
    Archive: {
        decode(
            id: number,
            lastFileId: number,
            fileCount: number,
            fileIds: Int32Array,
            fileNameHashes: Int32Array | undefined,
            buffer: never,
        ): ArchiveLike;
    };
    ModelData: { decode(data: Int8Array): ModelLike };
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const memMod = (await importFrom("rs/cache/store/MemoryStore.ts")) as {
        MemoryStore: { fromFiles(files: { files: Map<string, ArrayBuffer> }): { read(i: number, a: number): Int8Array } };
    };
    const bbMod = (await importFrom("rs/io/ByteBuffer.ts")) as { ByteBuffer: Original["ByteBuffer"] };
    const contMod = (await importFrom("rs/cache/Container.ts")) as { Container: Original["Container"] };
    const refMod = (await importFrom("rs/cache/ref/ReferenceTable.ts")) as { ReferenceTable: Original["ReferenceTable"] };
    const archMod = (await importFrom("rs/cache/Archive.ts")) as { Archive: Original["Archive"] };
    const modelMod = (await importFrom("rs/model/ModelData.ts")) as { ModelData: Original["ModelData"] };
    const bzMod = (await importFrom("rs/compression/Bzip2.ts")) as { Bzip2: { initWasm(): Promise<unknown> } };
    try {
        await bzMod.Bzip2.initWasm();
    } catch {
        // Fall back to the JS bzip2 decoder, as the original does.
    }

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const store = memMod.MemoryStore.fromFiles({ files });
    return {
        readGroup: (i, a) => store.read(i, a),
        ByteBuffer: bbMod.ByteBuffer,
        Container: contMod.Container,
        ReferenceTable: refMod.ReferenceTable,
        Archive: archMod.Archive,
        ModelData: modelMod.ModelData,
    };
}

function modelTable(orig: Original): ReferenceTableLike {
    const container = orig.Container.decode(new orig.ByteBuffer(orig.readGroup(255, MODEL_INDEX_ID)) as never);
    const payload = container.data.byteOffset === 0 ? container.data : new Int8Array(container.data);
    return orig.ReferenceTable.decode(new orig.ByteBuffer(payload) as never);
}

function modelData(orig: Original, table: ReferenceTableLike, id: number): Int8Array | undefined {
    const ref = table.getArchiveReference(id);
    if (!ref) return undefined;
    let raw: Int8Array;
    try {
        raw = orig.readGroup(MODEL_INDEX_ID, id);
    } catch {
        return undefined;
    }
    if (raw.byteLength === 0) return undefined;
    const container = orig.Container.decode(new orig.ByteBuffer(raw) as never);
    const archive = orig.Archive.decode(
        id,
        ref.lastFileId,
        ref.fileCount,
        ref.fileIds,
        ref.fileNameHashes,
        new orig.ByteBuffer(container.data) as never,
    );
    return archive.getFile(0)?.data;
}

function optI32s(w: Writer, label: string, arr: ArrayLike<number> | undefined): void {
    w.i32(`${label}Present`, arr ? 1 : 0);
    if (arr) w.i32s(label, arr);
}

function optNested(w: Writer, label: string, arr: ArrayLike<ArrayLike<number>> | undefined): void {
    w.i32(`${label}Present`, arr ? 1 : 0);
    if (arr) {
        w.i32(`${label}Count`, arr.length);
        for (let i = 0; i < arr.length; i++) {
            w.i32s(`${label}Item`, arr[i]);
        }
    }
}

function recordForModel(id: number, model: ModelLike): GoldenEntry {
    const w = new Writer()
        .i32("id", id)
        .i32("version", model.version)
        .i32("hdUvOrientation", model.hdUvOrientation)
        .i32("height", model.height)
        .i32("verticesCount", model.verticesCount)
        .i32("usedVertexCount", model.usedVertexCount)
        .i32("faceCount", model.faceCount)
        .i32("priority", model.priority)
        .i32("textureFaceCount", model.textureFaceCount)
        .i32("isBoundsCalculated", model.isBoundsCalculated ? 1 : 0)
        .i32s("verticesX", model.verticesX)
        .i32s("verticesY", model.verticesY)
        .i32s("verticesZ", model.verticesZ);
    optI32s(w, "contourVerticesY", model.contourVerticesY);
    w.i32s("indices1", model.indices1)
        .i32s("indices2", model.indices2)
        .i32s("indices3", model.indices3);
    optI32s(w, "faceRenderTypes", model.faceRenderTypes);
    optI32s(w, "faceRenderPriorities", model.faceRenderPriorities);
    optI32s(w, "faceAlphas", model.faceAlphas);
    optI32s(w, "textureCoords", model.textureCoords);
    w.i32s("faceColors", model.faceColors);
    optI32s(w, "faceTextures", model.faceTextures);
    optI32s(w, "vertexSkins", model.vertexSkins);
    optI32s(w, "faceSkins", model.faceSkins);
    optI32s(w, "textureRenderTypes", model.textureRenderTypes);
    optI32s(w, "textureMappingP", model.textureMappingP);
    optI32s(w, "textureMappingM", model.textureMappingM);
    optI32s(w, "textureMappingN", model.textureMappingN);
    optI32s(w, "textureScaleX", model.textureScaleX);
    optI32s(w, "textureScaleY", model.textureScaleY);
    optI32s(w, "textureScaleZ", model.textureScaleZ);
    optI32s(w, "textureRotation", model.textureRotation);
    optI32s(w, "textureDirection", model.textureDirection);
    optI32s(w, "textureSpeed", model.textureSpeed);
    optI32s(w, "textureTransU", model.textureTransU);
    optI32s(w, "textureTransV", model.textureTransV);
    optNested(w, "vertexLabels", model.vertexLabels);
    optNested(w, "faceLabels", model.faceLabels);
    optNested(w, "animMayaGroups", model.animMayaGroups);
    optNested(w, "animMayaScales", model.animMayaScales);
    w.i32("normalsPresent", model.normals ? 1 : 0)
        .i32("mergedNormalsPresent", model.mergedNormals ? 1 : 0)
        .i32("faceNormalsPresent", model.faceNormals ? 1 : 0);
    return { id: `${id}`, writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const table = modelTable(orig);
    const entries: GoldenEntry[] = [];
    for (const id of table.archiveIds) {
        const data = modelData(orig, table, id);
        if (!data) continue;
        const entry = recordForModel(id, orig.ModelData.decode(data));
        // Flatten: the Writer retains one Buffer per scalar plus every
        // field value; over ~50k models that exhausts the heap before
        // writeGolden runs. Collapse to the single payload Buffer and
        // drop the retained field values (generateOne keeps them for
        // --full diffs).
        const payload = entry.writer.payload();
        const internals = entry.writer as unknown as { parts: Buffer[]; fields: unknown[] };
        internals.parts = [payload];
        internals.fields.length = 0;
        entries.push(entry);
    }
    return entries;
}

async function generateOne(idStr: string): Promise<GoldenEntry | undefined> {
    if (!/^\d+$/.test(idStr)) return undefined;
    const orig = await loadOriginal(cacheDir());
    const id = Number(idStr);
    const data = modelData(orig, modelTable(orig), id);
    if (!data) return undefined;
    return recordForModel(id, orig.ModelData.decode(data));
}

const driver: GoldenDriver = { name: "modeldecode", generate, generateOne };
export default driver;
