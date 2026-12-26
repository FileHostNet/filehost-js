/**
 * Official JavaScript client for the FileHost.net API.
 *
 * One ES module, no dependencies. Node.js 18+, Deno, Bun and browsers (fetch, FormData, Blob).
 *
 *   curl -O https://filehost.net/sdk/filehost.mjs   (types: /sdk/filehost.d.ts)
 *
 *   import { FileHost } from './filehost.mjs';
 *   const fh = new FileHost(process.env.FILEHOST_API_KEY);
 *   const video = await fh.upload('movie.mp4', { title: 'My movie' });   // a path (Node) or a File/Blob
 *   console.log(video.file_code, await fh.fileInfo(video.file_code));
 *
 * Reference: https://filehost.net/api-docs (Markdown: /api-docs.md, OpenAPI: /openapi.json)
 * License: MIT
 */

export const VERSION = '1.0.3';
const DEFAULT_BASE_URL = 'https://api.filehost.net';
/** Files above this size go through the resumable (chunked) upload. */
export const CHUNKED_THRESHOLD = 64 * 1024 * 1024;
const CHUNK_PARALLEL = 3;
const CHUNK_PARALLEL_MAX = 8;

export class FileHostError extends Error {
    constructor(message, status = 0, body = null, retryAfter = null) {
        super(message);
        this.name = 'FileHostError';
        this.status = status;
        this.body = body;
        this.retryAfter = retryAfter;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = (name) => (typeof process !== 'undefined' && process.env ? process.env[name] : undefined);
const codes = (value) => (Array.isArray(value) ? value.join(',') : String(value));

function clean(params) {
    const out = {};
    for (const [k, v] of Object.entries(params || {})) {
        if (v === undefined || v === null) continue;
        out[k] = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    }
    return out;
}

export class FileHost {
    /**
     * @param {string} [apiKey] Your API key (Settings > API), default FILEHOST_API_KEY.
     * @param {{baseUrl?: string, timeout?: number, maxRetries?: number, fetch?: typeof fetch}} [options]
     */
    constructor(apiKey, options = {}) {
        this.apiKey = apiKey || env('FILEHOST_API_KEY') || '';
        if (!this.apiKey) throw new Error('An API key is required (Settings > API on filehost.net, or FILEHOST_API_KEY).');
        this.baseUrl = (options.baseUrl || env('FILEHOST_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.timeout = options.timeout ?? 60000;
        this.maxRetries = options.maxRetries ?? 3;
        this.fetch = options.fetch || globalThis.fetch.bind(globalThis);
        /** Rate limit headers of the last answer. */
        this.rateLimit = {};
    }

    url(path, params) {
        // On the API host (api.filehost.net) the paths have no /api prefix.
        const rel = /^https?:\/\/api\./i.test(this.baseUrl) ? path.replace(/^\/api(?=\/)/, '') : path;
        const url = new URL(/^https?:/.test(path) ? path : this.baseUrl + rel);
        for (const [k, v] of Object.entries(clean(params))) url.searchParams.set(k, v);
        return url.toString();
    }

    /** One HTTP request with retries on 429/503 and network errors. Returns the decoded JSON. */
    async send(url, { method = 'GET', body, headers = {}, envelope = true } = {}) {
        for (let attempt = 0; ; attempt++) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), this.timeout);
            let res;
            try {
                res = await this.fetch(url, {
                    method,
                    body,
                    headers: { 'X-API-Key': this.apiKey, Accept: 'application/json', ...headers },
                    signal: ctrl.signal,
                });
            } catch (err) {
                clearTimeout(timer);
                if (attempt < this.maxRetries) {
                    await sleep(Math.min(2 ** (attempt + 1), 30) * 1000);
                    continue;
                }
                throw new FileHostError('Network error: ' + (err && err.message ? err.message : err));
            }
            clearTimeout(timer);
            this.rateLimit = {};
            res.headers.forEach((v, k) => {
                if (/^x-(ratelimit|upload)/i.test(k)) this.rateLimit[k] = v;
            });
            const text = await res.text();
            let data;
            try {
                data = text ? JSON.parse(text) : {};
            } catch {
                data = { msg: text.slice(0, 200) };
            }
            const retryAfter = res.headers.get('retry-after');
            if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
                const wait = /^\d+$/.test(retryAfter || '') ? Number(retryAfter) : 2 ** (attempt + 1);
                await sleep(Math.min(Math.max(wait, 1), 60) * 1000);
                continue;
            }
            const failed = res.status >= 400
                || (envelope && typeof data.status === 'number' && data.status >= 400)
                || (!envelope && data.status === 'fail');
            if (failed) {
                throw new FileHostError(data.msg || data.message || 'Request failed', res.status, data, retryAfter);
            }
            return data;
        }
    }

    /** GET any API path ("/api/file/info") and return the `result` of the answer. */
    async request(path, params) {
        const data = await this.send(this.url(path, params));
        return data.result;
    }

    // -- account -------------------------------------------------------------------------------
    accountInfo() { return this.request('/api/account/info'); }
    /** Daily views and earnings: the last N days (default 7, max 120) or a date range (YYYY-MM-DD). */
    accountStats({ last, fromDate, toDate } = {}) { return this.request('/api/account/stats', { last, from_date: fromDate, to_date: toDate }); }

    // -- upload --------------------------------------------------------------------------------
    /** The URL a file is POSTed to (multipart field `file`). */
    uploadServer() { return this.request('/api/upload/server'); }
    /** A short-lived token for uploads from a browser (upload widget). Videos only, with `anyFile` every kind of file. */
    uploadToken({ folderId, ttl, anyFile } = {}) { return this.request('/api/upload/token', { fld_id: folderId, ttl, files: anyFile ? 1 : undefined }); }

    /**
     * Upload a file: a path (Node, Deno, Bun) or a File/Blob. Returns its file info (with file_code).
     * Files above 64 MB (or chunked: true) use the resumable upload.
     * @param {string|Blob} file
     * @param {{title?: string, folderId?: string, name?: string, chunked?: boolean, onProgress?: (sent: number, total: number) => void}} [options]
     */
    async upload(file, options = {}) {
        const source = await openSource(file, options.name);
        const chunked = options.chunked ?? source.size > CHUNKED_THRESHOLD;
        if (chunked) return this.uploadChunked(source, options);
        const url = await this.uploadServer();
        const form = new FormData();
        for (const [k, v] of Object.entries(clean({ title: options.title, fld_id: options.folderId }))) form.append(k, v);
        form.append('file', await source.slice(0, source.size), source.name);
        const data = await this.send(url, { method: 'POST', body: form });
        if (options.onProgress) options.onProgress(source.size, source.size);
        return Array.isArray(data.result) ? data.result[0] : data.result;
    }

    /** Resumable upload in parts. Starting it again for the same file continues where it stopped. */
    async uploadChunked(file, options = {}) {
        const source = file && file.slice && file.name !== undefined && file.size !== undefined && file.modified !== undefined
            ? file : await openSource(file, options.name);
        const form = new URLSearchParams(clean({ name: source.name, size: source.size, modified: source.modified, title: options.title, folder_id: options.folderId }));
        const state = await this.send(this.url('/api/uploads/chunked'), {
            method: 'POST', body: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, envelope: false,
        });
        const chunk = Number(state.chunk_bytes);
        // Parts may go straight to the upload host (chunk_url), authorized by chunk_token. One URL for
        // every part (index in X-Chunk-Index), so a browser asks the CORS preflight once per upload.
        const partUrl = (state.chunk_url || this.url(`/api/uploads/chunked/${state.upload_id}/`)) + 'chunk';
        const partHeaders = { 'Content-Type': 'application/octet-stream' };
        if (state.chunk_token) partHeaders['X-Upload-Token'] = state.chunk_token;
        const queue = (state.missing || []).slice();
        const before = source.size - queue.reduce((sum, i) => sum + Math.min(chunk, source.size - i * chunk), 0);
        let sent = before;
        if (options.onProgress) options.onProgress(sent, source.size);
        // Parts in parallel: 3, more on a fast line (about 3 s of sending queued, at most 8). In a
        // browser the first part goes alone so its preflight is answered once, not by each part.
        const started = Date.now();
        let underway = typeof document === 'undefined';
        const target = () => {
            if (!underway) return 1;
            const rate = (sent - before) / Math.max(0.5, (Date.now() - started) / 1000);
            return Math.max(CHUNK_PARALLEL, Math.min(CHUNK_PARALLEL_MAX, Math.ceil((rate * 3) / chunk) + 2));
        };
        await new Promise((resolve, reject) => {
            let active = 0;
            let failed = false;
            const fill = () => {
                if (failed) return;
                while (active < target() && queue.length) {
                    const index = queue.shift();
                    active++;
                    Promise.resolve(source.slice(index * chunk, Math.min((index + 1) * chunk, source.size)))
                        .then((part) => this.send(partUrl, { method: 'POST', body: part, headers: { ...partHeaders, 'X-Chunk-Index': String(index) }, envelope: false })
                            .then(() => {
                                sent += part.size ?? part.byteLength;
                                if (options.onProgress) options.onProgress(sent, source.size);
                            }))
                        .then(() => {
                            active--;
                            underway = true;
                            fill();
                        }, (err) => {
                            failed = true;
                            reject(err);
                        });
                }
                if (!active && !queue.length) resolve();
            };
            fill();
        });
        const done = await this.send(this.url(`/api/uploads/chunked/${state.upload_id}/complete`), { method: 'POST', envelope: false });
        return { file_code: done.code, ...done };
    }

    /** Copy your own file, or another user's public file when the owner allows copies. */
    clone(fileCode, { folderId } = {}) { return this.request('/api/file/clone', { file_code: fileCode, fld_id: folderId }); }

    // -- remote upload -------------------------------------------------------------------------
    /** Import a file from a public http(s) address. Returns the transfer code to poll. */
    remoteUpload(url, { folderId, title } = {}) { return this.request('/api/upload/url', { url, fld_id: folderId, new_title: title }); }
    remoteList() { return this.request('/api/urlupload/list'); }
    remoteStatus(code) { return this.request('/api/urlupload/status', { file_code: code }); }
    remoteSlots() { return this.request('/api/urlupload/slots'); }
    remoteRestartErrors() { return this.request('/api/urlupload/actions', { restart_errors: 1 }); }
    remoteClearErrors() { return this.request('/api/urlupload/actions', { clear_errors: 1 }); }
    remoteClearAll() { return this.request('/api/urlupload/actions', { clear_all: 1 }); }
    remoteDelete(code) { return this.request('/api/urlupload/actions', { delete_code: code }); }

    // -- folders -------------------------------------------------------------------------------
    folderCreate(name, { parentId } = {}) { return this.request('/api/folder/create', { name, parent_id: parentId }); }
    folderRename(folderId, name) { return this.request('/api/folder/rename', { fld_id: folderId, name }); }
    folderList({ folderId, onlyFolders } = {}) { return this.request('/api/folder/list', { fld_id: folderId, only_folders: onlyFolders }); }
    folderDelete(folderId) { return this.request('/api/folder/delete', { fld_id: folderId }); }

    // -- files ---------------------------------------------------------------------------------
    fileList({ page, perPage, folderId, created } = {}) { return this.request('/api/file/list', { page, per_page: perPage, fld_id: folderId, created }); }

    /** Every file, page by page. */
    async *iterFiles({ perPage = 200, folderId, created } = {}) {
        for (let page = 1; ; page++) {
            const result = (await this.fileList({ page, perPage, folderId, created })) || {};
            for (const f of result.files || []) yield f;
            if (page >= Number(result.total_pages || 1)) return;
        }
    }

    fileCheck(fileCodes) { return this.request('/api/file/check', { file_code: codes(fileCodes) }); }
    fileInfo(fileCodes) { return this.request('/api/file/info', { file_code: codes(fileCodes) }); }
    fileImage(fileCodes) { return this.request('/api/file/image', { file_code: codes(fileCodes) }); }
    fileRename(fileCode, title) { return this.request('/api/file/rename', { file_code: fileCode, title }); }
    fileMove(fileCode, folderId) { return this.request('/api/file/move', { file_code: fileCode, fld_id: folderId }); }
    fileDelete(fileCodes) { return this.request('/api/file/delete', { file_code: codes(fileCodes) }); }
    search(searchTerm, { page, perPage, folderId } = {}) { return this.request('/api/search/videos', { search_term: searchTerm, page, per_page: perPage, fld_id: folderId }); }

    // -- helpers -------------------------------------------------------------------------------
    /** Poll file info until the video can be played (canplay = 1). */
    async waitUntilReady(fileCode, { timeout = 3600000, interval = 10000 } = {}) {
        const end = Date.now() + timeout;
        for (;;) {
            let info = await this.fileInfo(fileCode);
            info = Array.isArray(info) ? info[0] : info;
            if (info && String(info.canplay) === '1') return info;
            if (Date.now() > end) throw new FileHostError('The video was not ready in time.');
            await sleep(interval);
        }
    }

    /** Embed player address with an optional remote poster and subtitles [{url, label}]. */
    embedUrl(fileCode, { poster, subtitles = [], subtitleJson } = {}) {
        const params = { c_poster: poster, subtitle_json: subtitleJson };
        subtitles.forEach((s, i) => {
            params[`c${i + 1}_file`] = s.url;
            params[`c${i + 1}_label`] = s.label;
        });
        return this.url('/e/' + encodeURIComponent(fileCode), params);
    }
}

/** A Blob/File as is, or a local path opened lazily (only the needed part is read). */
async function openSource(file, name) {
    if (typeof file !== 'string') {
        if (!file || typeof file.slice !== 'function') throw new TypeError('upload() takes a file path or a Blob/File.');
        return {
            name: name || file.name || 'upload.bin',
            size: file.size,
            modified: file.lastModified ? Math.floor(file.lastModified / 1000) : 0,
            slice: async (start, end) => file.slice(start, end),
        };
    }
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const stat = await fs.stat(file);
    return {
        name: name || path.basename(file),
        size: stat.size,
        modified: Math.floor(stat.mtimeMs / 1000),
        slice: async (start, end) => {
            const handle = await fs.open(file, 'r');
            try {
                const buf = new Uint8Array(end - start);
                let read = 0;
                while (read < buf.length) {
                    const { bytesRead } = await handle.read(buf, read, buf.length - read, start + read);
                    if (!bytesRead) break;
                    read += bytesRead;
                }
                return new Blob([buf.subarray(0, read)]);
            } finally {
                await handle.close();
            }
        },
    };
}

/**
 * Check the X-FileHost-Signature header of a webhook and return the decoded event.
 * `body` is the raw request body (string or bytes). Throws FileHostError when it does not match.
 */
export async function verifyWebhook(body, signatureHeader, secret, tolerance = 300) {
    const raw = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
    const parts = Object.fromEntries(String(signatureHeader || '').split(',').map((p) => p.split('=')));
    const t = parts.t || '';
    const enc = new TextEncoder();
    const webcrypto = globalThis.crypto && globalThis.crypto.subtle ? globalThis.crypto : (await import('node:crypto')).webcrypto;
    const key = await webcrypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const msg = new Uint8Array([...enc.encode(t + '.'), ...raw]);
    const mac = new Uint8Array(await webcrypto.subtle.sign('HMAC', key, msg));
    const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
    const given = String(parts.v1 || '');
    let diff = expected.length ^ given.length;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i % (given.length || 1));
    if (!/^\d+$/.test(t) || diff !== 0 || Math.abs(Date.now() / 1000 - Number(t)) > tolerance) {
        throw new FileHostError('Invalid webhook signature.', 400);
    }
    return JSON.parse(new TextDecoder().decode(raw));
}

export default FileHost;
