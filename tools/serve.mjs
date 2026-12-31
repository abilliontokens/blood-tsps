#!/usr/bin/env node
/**
 * Zero-dependency dev server for the Blood client build, adapted from
 * `tsps/client/scripts/serve-build.mjs`:
 *
 *   node tools/serve.mjs            serve dist/ on :3100
 *
 * Env: PORT (3100), HOST (0.0.0.0), TSPS_DIR (reference tree, default
 *      D:/blood-tsps/tsps), CACHE_DIR (override the /caches root),
 *      SERVER_API_URL (upstream for /api, default http://localhost:8080).
 *
 * Serves dist/ with the same cross-origin isolation headers as the original
 * (COOP/COEP so SharedArrayBuffer is available), HTTP Range for /caches/* from
 * the server caches, an /api proxy to the game server, and an SPA fallback.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const TSPS_DIR = process.env.TSPS_DIR ?? "D:/blood-tsps/tsps";
const CACHE_DIR = process.env.CACHE_DIR
    ? path.resolve(process.env.CACHE_DIR)
    : path.join(TSPS_DIR, "server", "caches");
const API_UPSTREAM = new URL(process.env.SERVER_API_URL ?? "http://localhost:8080");
const PORT = Number(process.env.PORT) || 3100;
const HOST = process.env.HOST || "0.0.0.0";

if (!fs.existsSync(path.join(root, "index.html"))) {
    console.error(`[tsps-serve] ${root} has no index.html. Run bun run build first.`);
    process.exit(1);
}

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
    ".pak": "application/octet-stream",
};

function isolationHeaders(userAgent) {
    const headers = {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        Vary: "User-Agent",
    };
    if (/(Chrome|Chromium|Edg|OPR)\//.test(userAgent) && !/(CriOS|FxiOS|EdgiOS)/.test(userAgent)) {
        headers["Cross-Origin-Embedder-Policy"] = "require-corp";
    }
    return headers;
}

function statOrNull(file) {
    try {
        return fs.statSync(file);
    } catch {
        return null;
    }
}

/** Maps a URL path to a file inside dist/ or the cache root, or null if it escapes. */
function resolveFile(urlPath) {
    let rel;
    try {
        rel = decodeURIComponent(urlPath);
    } catch {
        return null;
    }
    if (rel.includes("\0")) return null;
    if (rel.split("/").some((segment) => segment.startsWith("."))) return null;
    let base = root;
    if (rel.startsWith("/caches/")) {
        base = CACHE_DIR;
        rel = rel.slice("/caches".length);
    }
    const file = path.normalize(path.join(base, rel));
    if (file !== base && !file.startsWith(base + path.sep)) return null;
    return file;
}

function cacheControl(urlPath) {
    if (urlPath.startsWith("/caches/")) return "public, max-age=86400";
    // Dist code (html/js/wasm) is fetched versioned (`?v=`) by the host, and
    // no-store keeps an unversioned stale copy from ever being served either.
    return "no-store";
}

function respond(req, res, status, headers, body) {
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : body);
}

function sendFile(req, res, urlPath, file, stat) {
    const ext = path.extname(file).toLowerCase();
    const headers = {
        ...isolationHeaders(req.headers["user-agent"] || ""),
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl(urlPath),
        ETag: `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
    };
    if (req.headers["if-none-match"] === headers.ETag) {
        return respond(req, res, 304, headers);
    }

    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match && (match[1] || match[2])) {
            if (match[1]) {
                start = Number(match[1]);
                if (match[2]) end = Math.min(Number(match[2]), stat.size - 1);
            } else {
                start = Math.max(0, stat.size - Number(match[2]));
            }
            if (start > end || start >= stat.size) {
                headers["Content-Range"] = `bytes */${stat.size}`;
                return respond(req, res, 416, headers);
            }
            status = 206;
            headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
        }
    }

    headers["Content-Length"] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === "HEAD") return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
}

/** Proxies /api/* to the game server, stripping the prefix. */
function proxyApi(req, res, urlPath, search) {
    const targetPath = (urlPath.slice("/api".length) || "/") + search;
    const headers = { ...req.headers, host: API_UPSTREAM.host };
    const upstream = http.request(
        {
            hostname: API_UPSTREAM.hostname,
            port: API_UPSTREAM.port || 80,
            path: targetPath,
            method: req.method,
            headers,
        },
        (up) => {
            res.writeHead(up.statusCode ?? 502, {
                ...isolationHeaders(req.headers["user-agent"] || ""),
                ...up.headers,
            });
            up.pipe(res);
        },
    );
    upstream.on("error", (error) => {
        if (!res.headersSent) {
            respond(req, res, 502, { "Content-Type": "text/plain; charset=utf-8" }, `Bad gateway: ${error.message}`);
        } else {
            res.destroy();
        }
    });
    req.pipe(upstream);
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const urlPath = url.pathname;

    if (urlPath === "/api" || urlPath.startsWith("/api/")) {
        return proxyApi(req, res, urlPath, url.search);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
        return respond(req, res, 405, { Allow: "GET, HEAD" }, "Method not allowed");
    }

    const notFound = () =>
        respond(req, res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");

    let file = resolveFile(urlPath);
    if (!file) return notFound();

    let stat = statOrNull(file);
    if (stat?.isDirectory()) {
        file = path.join(file, "index.html");
        stat = statOrNull(file);
    }
    if (stat?.isFile()) return sendFile(req, res, urlPath, file, stat);
    if (urlPath.startsWith("/caches/") || path.extname(urlPath)) return notFound();
    const index = path.join(root, "index.html");
    const indexStat = statOrNull(index);
    if (!indexStat) return notFound();
    return sendFile(req, res, "/index.html", index, indexStat);
});

server.keepAliveTimeout = 30_000;
server.listen(PORT, HOST, () => {
    console.log(`[tsps-serve] serving ${root} on http://${HOST}:${PORT}`);
    console.log(`[tsps-serve] /caches/ -> ${CACHE_DIR}`);
    console.log(`[tsps-serve] /api -> ${API_UPSTREAM.href}`);
});
