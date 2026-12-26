/**
 * Types for the official FileHost.net JavaScript client (filehost.mjs).
 * Save next to filehost.mjs: curl -O https://filehost.net/sdk/filehost.d.ts
 */

export const VERSION: string;
export const CHUNKED_THRESHOLD: number;

export class FileHostError extends Error {
    /** HTTP status, 0 for network errors. */
    status: number;
    /** The decoded answer. */
    body: any;
    /** Seconds from the Retry-After header. */
    retryAfter: string | null;
}

export interface ClientOptions {
    /** Default https://api.filehost.net (or FILEHOST_BASE_URL). */
    baseUrl?: string;
    /** Milliseconds per request, default 60000. */
    timeout?: number;
    /** Retries on 429, 503 and network errors, default 3. */
    maxRetries?: number;
    fetch?: typeof fetch;
}

export interface FileInfo {
    file_code: string;
    filecode: string;
    /** "file": not a video, stored as it is (no player, thumbnails or length). */
    type: 'video' | 'file';
    title: string;
    /** Watch page, or the download page of a file that is not a video. */
    download_url: string;
    protected_dl: string;
    /** Embed player. */
    protected_embed: string;
    thumbnail: string;
    thumbnails: { single?: string; grid2?: string; grid3?: string; grid4?: string };
    /** "1" once processing finished. */
    canplay: string;
    /** Duration in seconds. */
    length: string;
    views: string;
    size: string;
    uploaded: string;
    public: string;
    fld_id: string;
    last_view: string;
    status: number;
    [key: string]: any;
}

export interface FileList {
    total_pages: number;
    files: FileInfo[];
    [key: string]: any;
}

export interface ChunkedUploadResult {
    file_code: string;
    status: 'ok';
    kind: string;
    code: string;
    video?: { public_id: string; title: string; status: string; watch_url: string; embed_url: string };
    [key: string]: any;
}

export interface UploadOptions {
    title?: string;
    folderId?: string;
    /** File name when uploading a Blob without one. */
    name?: string;
    /** Force (or prevent) the resumable upload; default: files above 64 MB. */
    chunked?: boolean;
    onProgress?: (sent: number, total: number) => void;
}

export class FileHost {
    constructor(apiKey?: string, options?: ClientOptions);
    apiKey: string;
    baseUrl: string;
    /** Rate limit headers of the last answer (x-ratelimit-remaining-hour and so on). */
    rateLimit: Record<string, string>;

    url(path: string, params?: Record<string, unknown>): string;
    send(url: string, init?: { method?: string; body?: any; headers?: Record<string, string>; envelope?: boolean }): Promise<any>;
    /** GET any API path and return the `result` of the answer. */
    request<T = any>(path: string, params?: Record<string, unknown>): Promise<T>;

    accountInfo(): Promise<Record<string, any>>;
    accountStats(options?: { last?: number; fromDate?: string; toDate?: string }): Promise<any>;

    uploadServer(): Promise<string>;
    uploadToken(options?: { folderId?: string; ttl?: number; /** Take every kind of file (default: videos only). */ anyFile?: boolean }): Promise<{ token: string; expires_at: string; max_bytes: number; upload_url: string; fld_id: string }>;
    upload(file: string | Blob, options?: UploadOptions): Promise<FileInfo | ChunkedUploadResult>;
    uploadChunked(file: string | Blob, options?: UploadOptions): Promise<ChunkedUploadResult>;
    clone(fileCode: string, options?: { folderId?: string }): Promise<any>;

    remoteUpload(url: string, options?: { folderId?: string; title?: string }): Promise<any>;
    remoteList(): Promise<any>;
    remoteStatus(code: string): Promise<any>;
    remoteSlots(): Promise<any>;
    remoteRestartErrors(): Promise<any>;
    remoteClearErrors(): Promise<any>;
    remoteClearAll(): Promise<any>;
    remoteDelete(code: string): Promise<any>;

    folderCreate(name: string, options?: { parentId?: string }): Promise<any>;
    folderRename(folderId: string, name: string): Promise<any>;
    folderList(options?: { folderId?: string; onlyFolders?: boolean }): Promise<any>;
    folderDelete(folderId: string): Promise<any>;

    fileList(options?: { page?: number; perPage?: number; folderId?: string; created?: string | number }): Promise<FileList>;
    iterFiles(options?: { perPage?: number; folderId?: string; created?: string | number }): AsyncGenerator<FileInfo>;
    fileCheck(fileCodes: string | string[]): Promise<any>;
    fileInfo(fileCodes: string | string[]): Promise<FileInfo[]>;
    fileImage(fileCodes: string | string[]): Promise<any>;
    fileRename(fileCode: string, title: string): Promise<any>;
    fileMove(fileCode: string, folderId: string): Promise<any>;
    fileDelete(fileCodes: string | string[]): Promise<any>;
    search(searchTerm: string, options?: { page?: number; perPage?: number; folderId?: string }): Promise<any>;

    waitUntilReady(fileCode: string, options?: { timeout?: number; interval?: number }): Promise<FileInfo>;
    embedUrl(fileCode: string, options?: { poster?: string; subtitles?: { url: string; label: string }[]; subtitleJson?: string }): string;
}

/** Check the X-FileHost-Signature header of a webhook and return the decoded event. */
export function verifyWebhook(body: string | ArrayBuffer | Uint8Array, signatureHeader: string, secret: string, tolerance?: number): Promise<{
    id: string;
    event: 'video.uploaded' | 'video.ready' | 'video.failed' | 'video.deleted' | 'remote_upload.completed' | 'remote_upload.failed' | 'payout.updated' | string;
    created_at: string;
    data: Record<string, any>;
}>;

export default FileHost;
