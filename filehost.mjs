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

export const VERSION = '1.0.6';
const DEFAULT_BASE_URL = 'https://api.filehost.net';
/** Files above this size go through the resumable (chunked) upload. */
export const CHUNKED_THRESHOLD = 64 * 1024 * 1024;
const CHUNK_PARALLEL = 6;
const CHUNK_PARALLEL_MAX = 16;
// Longest Retry-After waited for; a longer one is thrown, with retryAfter, for the caller to decide.
const MAX_RETRY_WAIT = 300;
// A finished upload is asked for this long while the server works on it or cannot be reached.
const FINISH_WAIT = 15 * 60000;
// fetch cannot see an upload moving: a request with a body gets this much time on top, by its size. Per part,
// with CHUNK_PARALLEL of them sharing the line.
const SLOWEST_BYTES_PER_SECOND = 12 * 1024;
const GATEWAY = [502, 504, 520, 521, 522, 523, 524];

export class FileHostError extends Error {
    constructor(message, status = 0, body = null, retryAfter = null) {
        super(message);
        this.name = 'FileHostError';
        this.status = status;
        this.body = body;
        this.retryAfter = retryAfter;
    }
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) return reject(canceled());
        const stop = () => {
            clearTimeout(timer);
            reject(canceled());
        };
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', stop);
            resolve();
        }, ms);
        if (signal) signal.addEventListener('abort', stop, { once: true });
    });
}
const canceled = () => new FileHostError('Canceled.');
// Blobs without a date: one number each, so two different ones never continue each other's upload.
const blobStamps = new WeakMap();
function blobStamp(blob) {
    if (!blobStamps.has(blob)) blobStamps.set(blob, Math.floor(Math.random() * 2 ** 50) + 1);
    return blobStamps.get(blob);
}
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
     * @param {{baseUrl?: string, timeout?: number, maxRetries?: number, fetch?: typeof fetch, uploadToken?: string}} [options]
     * With `uploadToken` and no key (a browser) the client can upload, and nothing else.
     */
    constructor(apiKey, options = {}) {
        this.token = apiKey ? '' : options.uploadToken || '';
        this.apiKey = apiKey || (this.token ? '' : env('FILEHOST_API_KEY') || '');
        if (!this.apiKey && !this.token) throw new Error('An API key is required (Settings > API on filehost.net, or FILEHOST_API_KEY).');
        this.baseUrl = (options.baseUrl || env('FILEHOST_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.timeout = options.timeout ?? 60000;
        this.maxRetries = options.maxRetries ?? 3;
        this.retryDelay = options.retryDelay ?? 1000;
        this.fetch = options.fetch || globalThis.fetch.bind(globalThis);
        /** Rate limit headers of the last answer. */
        this.rateLimit = {};
    }

    url(path, params) {
        // On the API host (api.filehost.net) the paths have no /api prefix.
        const rel = /^https?:\/\/api\./i.test(this.baseUrl) ? path.replace(/^\/api(?=\/)/, '') : path;
        // Pages (the player, the watch page) are on the site, not on the API host.
        const base = /^\/[evdf]\//.test(path) ? this.baseUrl.replace(/^(https?:\/\/)api\./i, '$1') : this.baseUrl;
        const url = new URL(/^https?:/.test(path) ? path : base + rel);
        for (const [k, v] of Object.entries(clean(params))) url.searchParams.set(k, v);
        return url.toString();
    }

    /**
     * One HTTP request. Retries on 429/503 and, unless `repeat` is false (a call that must not run
     * twice), on network errors, timeouts and gateway errors. Returns the decoded JSON.
     */
    async send(url, { method = 'GET', body, headers = {}, envelope = true, repeat = true, bytes = 0, signal, key = true, retries = this.maxRetries, maxWait = MAX_RETRY_WAIT } = {}) {
        const auth = !key ? {} : this.token ? { 'X-FileHost-Upload-Token': this.token } : { 'X-API-Key': this.apiKey };
        for (let attempt = 0; ; attempt++) {
            if (signal && signal.aborted) throw canceled();
            const ctrl = new AbortController();
            const stop = () => ctrl.abort();
            if (signal) signal.addEventListener('abort', stop, { once: true });
            const timer = setTimeout(stop, this.timeout + (bytes / SLOWEST_BYTES_PER_SECOND) * 1000);
            const backoff = Math.min(2 ** (attempt + 1), 30) * this.retryDelay;
            let res;
            let text;
            try {
                res = await this.fetch(url, { method, body, headers: { ...auth, Accept: 'application/json', ...headers }, signal: ctrl.signal });
                text = await res.text();
            } catch (err) {
                if (signal && signal.aborted) throw canceled();
                if (repeat && attempt < retries) {
                    await sleep(backoff, signal);
                    continue;
                }
                const reason = ctrl.signal.aborted ? 'the request timed out' : err && err.message ? err.message : String(err);
                throw new FileHostError('Network error: ' + reason + (repeat ? '' : '. The request may have reached the server: check before sending it again.'));
            } finally {
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', stop);
            }
            this.rateLimit = {};
            res.headers.forEach((v, k) => {
                if (/^x-(ratelimit|upload)/i.test(k)) this.rateLimit[k] = v;
            });
            let data;
            try {
                data = text ? JSON.parse(text) : {};
            } catch {
                data = { msg: text.slice(0, 200) };
            }
            const retryAfter = res.headers.get('retry-after');
            if (attempt < retries) {
                // "wait" (a full encoding queue) is for the caller: it has its own longest wait.
                const busy = (res.status === 429 && data.status !== 'wait') || res.status === 503;
                const asked = Number(retryAfter || data.retry_after);
                const wait = busy && asked > 0 ? asked * 1000 : backoff;
                if ((busy && wait <= maxWait * 1000) || (repeat && GATEWAY.includes(res.status))) {
                    await sleep(wait, signal);
                    continue;
                }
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
    async request(path, params, options) {
        const data = await this.send(this.url(path, params), options);
        return data.result;
    }

    // -- account -------------------------------------------------------------------------------
    accountInfo() { return this.request('/api/account/info'); }
    /** Daily views and earnings: the last N days (default 7, max 120) or a date range (YYYY-MM-DD). */
    accountStats({ last, fromDate, toDate } = {}) { return this.request('/api/account/stats', { last, from_date: fromDate, to_date: toDate }); }

    dmcaList({ page, perPage } = {}) { return this.request('/api/dmca/list', { page, per_page: perPage }); }

    // -- upload --------------------------------------------------------------------------------
    /** The URL a file is POSTed to (multipart field `file`). */
    uploadServer() { return this.request('/api/upload/server'); }
    /** A short-lived token for uploads from a browser (upload widget). Videos only, with `anyFile` every kind of file. */
    uploadToken({ folderId, ttl, anyFile } = {}) { return this.request('/api/upload/token', { fld_id: folderId, ttl, files: anyFile ? 1 : undefined }); }

    /**
     * Upload a file: a path (Node, Deno, Bun) or a File/Blob. Returns its file info (with file_code).
     * Files above 64 MB (or chunked: true, or with an upload token) use the resumable upload.
     * @param {string|Blob} file
     * @param {{title?: string, folderId?: string, name?: string, chunked?: boolean, onProgress?: (sent: number, total: number) => void, signal?: AbortSignal, queueTimeout?: number}} [options]
     */
    async upload(file, options = {}) {
        const source = await openSource(file, options.name);
        // The direct upload needs the key: a token sends everything in parts.
        const chunked = this.token ? true : options.chunked ?? source.size > CHUNKED_THRESHOLD;
        if (chunked) return this.uploadChunked(source, options);
        const url = await this.request('/api/upload/server', {}, { signal: options.signal });
        const form = new FormData();
        for (const [k, v] of Object.entries(clean({ title: options.title, fld_id: options.folderId }))) form.append(k, v);
        form.append('file', await source.slice(0, source.size), source.name);
        if (options.onProgress) options.onProgress(0, source.size);
        // Never sent twice on its own: the first one may have been stored.
        const data = await this.send(url, { method: 'POST', body: form, repeat: false, bytes: source.size, signal: options.signal });
        if (options.onProgress) options.onProgress(source.size, source.size);
        return Array.isArray(data.result) ? data.result[0] : data.result;
    }

    /**
     * Resumable upload in parts. Starting it again for the same file continues where it stopped.
     * Aborting `signal` cancels the upload on the server too. `queueTimeout`: how long (ms) to wait
     * while the account's encoding queue is full, default 1 hour, 0 = fail at once.
     */
    async uploadChunked(file, options = {}) {
        const source = file && file.slice && file.name !== undefined && file.size !== undefined && file.modified !== undefined
            ? file : await openSource(file, options.name);
        const { signal } = options;
        if (signal && signal.aborted) throw canceled();
        const form = new URLSearchParams(clean({ name: source.name, size: source.size, modified: source.modified, title: options.title, folder_id: options.folderId }));
        const state = await this.startUpload(form.toString(), options);
        const own = this.url(`/api/uploads/chunked/${state.upload_id}/`);
        let done;
        try {
            if (signal && signal.aborted) throw canceled();
            // Parts may go straight to the upload host (chunk_url), authorized by chunk_token alone. One
            // URL for every part (index in X-Chunk-Index), so a browser asks the CORS preflight once per upload.
            const route = {
                url: (state.chunk_url || own) + 'chunk',
                fallback: state.chunk_url_fallback ? state.chunk_url_fallback + 'chunk' : '',
                token: state.chunk_url ? state.chunk_token || '' : '',
                failures: 0,
            };
            await this.sendParts(source, state.missing || [], Number(state.chunk_bytes), route, options);
            done = await this.finishUpload(own + 'complete', (missing) => this.sendParts(source, missing, Number(state.chunk_bytes), route, options), signal);
        } catch (err) {
            // Any other failure leaves the upload open, to be continued.
            if (signal && signal.aborted) {
                await this.send(own + 'cancel', { method: 'POST', envelope: false, retries: 1 }).catch(() => {});
                throw canceled();
            }
            throw err;
        }
        return this.uploadedRow(done);
    }

    /** Starts (or resumes) a chunked upload, waiting while the encoding queue is full. */
    async startUpload(body, { signal, queueTimeout = 3600000 }) {
        const until = Date.now() + queueTimeout;
        for (;;) {
            try {
                return await this.send(this.url('/api/uploads/chunked'), {
                    method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, envelope: false,
                });
            } catch (err) {
                if (err.status !== 429 || !err.body || err.body.status !== 'wait') throw err;
                const wait = Math.max(1, Number(err.body.retry_after || err.retryAfter) || 60) * 1000;
                if (Date.now() + wait > until) throw err;
                await sleep(wait, signal);
            }
        }
    }

    async sendParts(source, missing, chunk, route, { signal, onProgress }) {
        const queue = missing.slice();
        const before = source.size - queue.reduce((sum, i) => sum + Math.min(chunk, source.size - i * chunk), 0);
        let sent = before;
        if (onProgress) onProgress(sent, source.size);
        // Stops the other parts when one fails or the caller cancels.
        const stop = new AbortController();
        const onAbort = () => stop.abort();
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        // Parts in parallel: 6, more on a fast line (about 3 s of sending queued, at most 16). In a
        // browser the first part goes alone so its preflight is answered once, not by each part.
        const started = Date.now();
        let underway = typeof document === 'undefined';
        const target = () => {
            if (!underway) return 1;
            const rate = (sent - before) / Math.max(0.5, (Date.now() - started) / 1000);
            return Math.max(CHUNK_PARALLEL, Math.min(CHUNK_PARALLEL_MAX, Math.ceil((rate * 3) / chunk) + 2));
        };
        try {
            await new Promise((resolve, reject) => {
                let active = 0;
                const fill = () => {
                    if (stop.signal.aborted) return;
                    while (active < target() && queue.length) {
                        const index = queue.shift();
                        active++;
                        Promise.resolve(source.slice(index * chunk, Math.min((index + 1) * chunk, source.size)))
                            .then((part) => this.sendPart(route, index, part, stop.signal).then(() => {
                                sent += part.size ?? part.byteLength;
                                if (onProgress) onProgress(sent, source.size);
                            }))
                            .then(() => {
                                active--;
                                underway = true;
                                fill();
                            }, (err) => {
                                stop.abort();
                                reject(err);
                            });
                    }
                    if (!active && !queue.length) resolve();
                };
                fill();
            });
        } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    /** One part, sent again when the line or the server fails; to the fallback host when the first cannot be reached. */
    async sendPart(route, index, part, signal) {
        for (let attempt = 0; ; attempt++) {
            const url = route.url;
            const headers = { 'Content-Type': 'application/octet-stream', 'X-Chunk-Index': String(index) };
            if (route.token) headers['X-Upload-Token'] = route.token;
            try {
                await this.send(url, { method: 'POST', body: part, headers, envelope: false, key: !route.token, retries: 0, bytes: part.size, signal });
                if (url === route.url) route.failures = 0;
                return;
            } catch (err) {
                const s = err.status;
                if (signal.aborted || !(s === 0 || s === 400 || s === 408 || s === 429 || (s >= 500 && s !== 507))) throw err;
                if ((s === 0 || (s >= 502 && s !== 507)) && url === route.url && route.fallback && url !== route.fallback && ++route.failures >= 2) {
                    route.url = route.fallback;
                }
                if (attempt >= this.maxRetries) throw err;
                const wait = Number(err.retryAfter) * 1000 || Math.min(2 ** (attempt + 1), 30) * this.retryDelay;
                await sleep(Math.min(wait, MAX_RETRY_WAIT * 1000), signal);
            }
        }
    }

    /**
     * Asks the server to finish the upload until it answers. Asking again is always safe: once done it
     * answers the stored result again.
     */
    async finishUpload(url, resend, signal) {
        const until = Date.now() + FINISH_WAIT;
        for (let rounds = 0; ;) {
            try {
                return await this.send(url, { method: 'POST', envelope: false, retries: 0, signal });
            } catch (err) {
                const body = err.body || {};
                if (signal && signal.aborted) throw err;
                if (err.status === 409 && body.missing && body.missing.length && rounds++ < 5) {
                    await resend(body.missing);
                    continue;
                }
                const again = [0, 429, 503, ...GATEWAY].includes(err.status) || (err.status === 409 && body.state === 'finishing');
                const wait = Number(body.retry_after || err.retryAfter) * 1000 || 5 * this.retryDelay;
                if (!again || Date.now() + wait > until) throw err;
                await sleep(wait, signal);
            }
        }
    }

    /** The answer of a finished upload as the same row a small upload returns. Never fails: the file is stored. */
    async uploadedRow(done) {
        const code = done.code;
        let row;
        if (!this.token) {
            try {
                const rows = await this.request('/api/file/info', { file_code: code }, { retries: 1, maxWait: 10 });
                row = rows.find((r) => r.file_code === code);
            } catch {
                // The links of the upload's own answer below.
            }
        }
        if (!row) {
            const file = done.kind === 'file' ? done.file || {} : null;
            const video = done.video || {};
            const page = (file ? file.url : video.watch_url) || '';
            row = {
                file_code: code, filecode: code, type: file ? 'file' : 'video', title: (file ? file.name : video.title) || '',
                download_url: page, protected_dl: page, protected_embed: video.embed_url || '', status: 200,
            };
        }
        return { ...done, ...row, file_code: code, status: done.status ?? 'ok' }; // 'ok' for a resumable upload since 1.0.0
    }

    /** Copy your own file, or another user's public file when the owner allows copies. */
    clone(fileCode, { folderId } = {}) { return this.request('/api/file/clone', { file_code: fileCode, fld_id: folderId }, { repeat: false }); }

    // -- remote upload -------------------------------------------------------------------------
    /** Import a file from a public http(s) address. Returns the transfer code to poll. */
    remoteUpload(url, { folderId, title } = {}) { return this.request('/api/upload/url', { url, fld_id: folderId, new_title: title }, { repeat: false }); }
    remoteList() { return this.request('/api/urlupload/list'); }
    remoteStatus(code) { return this.request('/api/urlupload/status', { file_code: code }); }
    /** {total_slots, used_slots} */
    async remoteSlots() {
        const data = await this.send(this.url('/api/urlupload/slots'));
        return { total_slots: data.total_slots, used_slots: data.used_slots };
    }
    /** The actions below return the server's message. */
    async remoteAction(params) { return (await this.send(this.url('/api/urlupload/actions', params))).msg; }
    remoteRestartErrors() { return this.remoteAction({ restart_errors: 1 }); }
    remoteClearErrors() { return this.remoteAction({ clear_errors: 1 }); }
    remoteClearAll() { return this.remoteAction({ clear_all: 1 }); }
    remoteDelete(code) { return this.remoteAction({ delete_code: code }); }

    // -- folders -------------------------------------------------------------------------------
    /** `type: 'file'` here and below: the folders of files that are not videos, and those files. */
    folderCreate(name, { parentId, type } = {}) { return this.request('/api/folder/create', { name, parent_id: parentId, type }, { repeat: false }); }
    folderRename(folderId, name) { return this.request('/api/folder/rename', { fld_id: folderId, name }); }
    folderList({ folderId, onlyFolders, type } = {}) { return this.request('/api/folder/list', { fld_id: folderId, only_folders: onlyFolders, type }); }
    folderDelete(folderId) { return this.request('/api/folder/delete', { fld_id: folderId }); }

    // -- files ---------------------------------------------------------------------------------
    fileList({ page, perPage, folderId, created, type } = {}) { return this.request('/api/file/list', { page, per_page: perPage, fld_id: folderId, created, type }); }

    /** Every file, page by page. */
    async *iterFiles({ perPage = 200, folderId, created, type } = {}) {
        for (let page = 1; ; page++) {
            const result = (await this.fileList({ page, perPage, folderId, created, type })) || {};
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
    search(searchTerm, { page, perPage, folderId, type } = {}) { return this.request('/api/search/videos', { search_term: searchTerm, page, per_page: perPage, fld_id: folderId, type }); }

    // -- helpers -------------------------------------------------------------------------------
    /**
     * Poll until the video can be played (canplay = 1); a file that is not a video is ready at once,
     * a video that failed throws. The pause grows from `interval` to a minute to spare the call limit.
     */
    async waitUntilReady(fileCode, { timeout = 3600000, interval = 10000 } = {}) {
        const end = Date.now() + timeout;
        for (let pause = interval; ; pause = Math.min(pause * 1.5, Math.max(interval, 60000))) {
            try {
                let info = await this.fileInfo(fileCode);
                info = Array.isArray(info) ? info[0] : info;
                if (info && (info.type === 'file' || String(info.canplay) === '1')) return info;
                const check = await this.fileCheck(fileCode);
                if (check && check[0] && check[0].status === 'Error') throw new FileHostError('The video could not be processed.', 0, info);
            } catch (err) {
                if (err.status !== 429) throw err;
                pause = Math.max(pause, Number(err.retryAfter) * 1000 || 0);
            }
            if (Date.now() > end) throw new FileHostError('The video was not ready in time.');
            await sleep(pause);
        }
    }

    /** Embed player address with an optional remote poster and subtitles [{url, label}]. */
    embedUrl(fileCode, { poster, subtitles = [], subtitleJson } = {}) {
        const params = { c_poster: poster, subtitle_json: subtitleJson };
        subtitles.forEach((s, i) => {
            params[`c${i + 1}_file`] = s.url;
            params[`c${i + 1}_label`] = s.label;
        });
        // The player is on the site, not on the API host.
        const site = this.baseUrl.replace(/^(https?:\/\/)api\./i, '$1');
        return this.url(site + '/e/' + encodeURIComponent(fileCode), params);
    }
}

/** A Blob/File as is, or a local path opened lazily (only the needed part is read). */
async function openSource(file, name) {
    if (typeof file !== 'string') {
        if (!file || typeof file.slice !== 'function') throw new TypeError('upload() takes a file path or a Blob/File.');
        return {
            name: name || file.name || 'upload.bin',
            size: file.size,
            modified: file.lastModified ? Math.floor(file.lastModified / 1000) : blobStamp(file),
            slice: async (start, end) => file.slice(start, end),
        };
    }
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    let stat = null;
    try {
        await fs.access(file, 4); // readable, before anything is sent
        stat = await fs.stat(file);
    } catch {
        stat = null;
    }
    if (!stat || !stat.isFile()) throw new FileHostError('File not found or not readable: ' + file);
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
