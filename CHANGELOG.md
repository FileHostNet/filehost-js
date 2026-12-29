# Changelog

## 1.0.6 (2026-12-29)

- Code written for 1.0.0 works unchanged again: a resumable upload answers `status` "ok" (1.0.4 and 1.0.5 said 200), addresses of watch and embed pages point to the site, and `dmcaList()` is back.
- Types: `ChunkedUploadResult` and `thumbnails` as in 1.0.0.

## 1.0.5 (2026-12-29)

- Faster uploads of large files: 6 parts go up at once from the start (was 3), up to 16 on a fast connection (was 8).
- Slow connections: a part whose last bytes are still on their way is waited for, instead of failing with a timeout and being sent again.

## 1.0.4 (2026-12-26)

- `embedUrl()` points to the site. With the default address it pointed to the API host, where there is no player.
- `upload()` returns the file's row (`download_url`, `protected_embed`, `type` and so on) for every size. For resumable uploads `status` is now 200, as for small ones.
- Finishing a large upload is asked for up to 15 minutes while the server is still working on it or cannot be reached.
- Sending a file has no limit on the whole time any more, a request only times out after a generous limit that grows with its size.
- Calls that must not run twice (direct upload, copy, new folder, remote upload) are no longer repeated after a network error or timeout.
- A full encoding queue is waited for (`queueTimeout`, up to 1 hour by default) instead of failing. Longer `Retry-After` times are kept: nothing is tried earlier than the server asks.
- The API key is no longer sent to the upload hosts that take parts with their own token, and parts go to the fallback address when the first cannot be reached.
- New: browsers can upload with an upload token (`new FileHost(null, { uploadToken })`), and `signal` cancels an upload.
- New: `type: 'file'` for listing, searching and folders of files that are not videos.
- `remoteSlots()` returns `{total_slots, used_slots}` and the remote actions return the server's message (they returned nothing).
- `waitUntilReady()` returns at once for a file that is not a video and throws at once when processing failed.
- Small uploads report progress 0 and 100%. A missing file is named before any request. Two Blobs without a date no longer continue each other's upload.

## 1.0.3 (2026-12-26)

- Upload tokens take videos only unless you ask for every kind of file (`uploadToken({ anyFile: true })`).
- `fileInfo()` types: a file that is not a video has the type `file` and no thumbnails.

## 1.0.2 (2026-12-19)

- The default address is the API host, `https://api.filehost.net` (was `https://filehost.net`). A `baseUrl` set to the site still works.

## 1.0.1 (2026-12-13)

- Faster resumable uploads: parts go up in parallel (3, up to 8 on a fast connection) instead of one at a time, all to one address per upload (index in `X-Chunk-Index`), so a browser asks the CORS preflight once per upload.

## 1.0.0 (2026-12-06)

- First public release.
