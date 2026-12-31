// Builds dist assets.pak: the client's GLSL sources with `#include` lines
// resolved exactly as ts-shader-loader (the craco webpack loader) resolves
// them, plus render/mapAreas.json.
//
// Include rules (ts-shader-loader/lib/index.ts): lines matching
// /^#include "([./\w_-]+)";?/im are replaced by the included file's content,
// resolved relative to the including file's directory ("./" + key first,
// then the key as-is), recursively, first occurrence in the source. The
// entry shader set is the .glsl imports of render/shaders/Shaders.ts.
//
// Pack format: "TPAK", u32le count, per entry u32le name length + name
// (UTF-8), u32le data length + data. Entry names are shader basenames
// (e.g. "main.vert.glsl") and "mapAreas.json". Blood reads it with
// assets.Pak (pkg/tsps/assets/pak.blood).
//
// CLI: bun tools/build-assets.ts <outFile>
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Fresh per expandShader call: matchAll would otherwise share lastIndex.
function includeRe(): RegExp {
    return /^#include "([./\w_-]+)";?/gim;
}

async function resolveInclude(contextDir: string, key: string): Promise<string> {
    const candidates = [path.resolve(contextDir, key), path.resolve(contextDir, `./${key}`)];
    for (const c of candidates) {
        if (existsSync(c)) return c;
    }
    throw new Error(`cannot resolve #include "${key}" from ${contextDir}`);
}

/** Expands one shader file the way ts-shader-loader does (see header). */
async function expandShader(file: string): Promise<string> {
    let source = await readFile(file, "utf8");
    const context = path.dirname(file);
    const imports: { key: string; target: string }[] = [];
    for (const m of source.matchAll(includeRe())) {
        imports.push({ key: m[1]!, target: m[0] });
    }
    // The loader pops from the end and splices the first occurrence.
    while (imports.length > 0) {
        const imp = imports.pop()!;
        const resolved = await resolveInclude(context, imp.key);
        const parsed = await expandShader(resolved);
        const at = source.indexOf(imp.target);
        if (at < 0) throw new Error(`#include "${imp.key}" not found in ${file}`);
        source = source.slice(0, at) + parsed + source.slice(at + imp.target.length);
    }
    return source;
}

async function shaderEntries(clientDir: string): Promise<{ name: string; data: Buffer }[]> {
    const shadersTs = await readFile(path.join(clientDir, "render/shaders/Shaders.ts"), "utf8");
    const entries: { name: string; data: Buffer }[] = [];
    for (const m of shadersTs.matchAll(/from\s+"(\.\/[^"]+\.glsl)"/g)) {
        const rel = m[1]!;
        const file = path.join(clientDir, "render/shaders", rel);
        entries.push({ name: path.basename(rel), data: Buffer.from(await expandShader(file), "utf8") });
    }
    if (entries.length === 0) throw new Error("no .glsl imports found in Shaders.ts");
    return entries;
}

export async function buildAssets(outFile: string): Promise<void> {
    const tsps = process.env.TSPS_DIR ?? "D:/blood-tsps/tsps";
    const clientDir = path.join(tsps, "client");
    const entries = await shaderEntries(clientDir);
    entries.push({
        name: "mapAreas.json",
        data: await readFile(path.join(clientDir, "render/mapAreas.json")),
    });

    const parts: Buffer[] = [Buffer.from("TPAK", "ascii")];
    const count = Buffer.alloc(4);
    count.writeUInt32LE(entries.length, 0);
    parts.push(count);
    for (const e of entries) {
        const name = Buffer.from(e.name, "utf8");
        const nameLen = Buffer.alloc(4);
        nameLen.writeUInt32LE(name.length, 0);
        parts.push(nameLen, name);
        const dataLen = Buffer.alloc(4);
        dataLen.writeUInt32LE(e.data.length, 0);
        parts.push(dataLen, e.data);
    }
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, Buffer.concat(parts));
}

// Bun sets import.meta.main; no @types/bun here, hence the local shape.
const meta: { main?: boolean } = import.meta;
if (meta.main) {
    const out = Bun.argv[2];
    if (!out) {
        console.error("usage: bun tools/build-assets.ts <outFile>");
        process.exit(2);
    }
    await buildAssets(out);
    console.log(`wrote ${out}`);
}
