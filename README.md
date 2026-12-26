# FileHost.net JavaScript client

Official client for the [FileHost.net](https://filehost.net) API: upload videos and files (large files resumably), import from URLs, manage files and folders, read views and earnings, and check webhook signatures. One ES module with TypeScript types, no dependencies. Node.js 18+, Deno, Bun and browsers.

```
npm install @filehost/client
```

```js
import { FileHost, FileHostError } from '@filehost/client';

const fh = new FileHost(process.env.FILEHOST_API_KEY); // keys are in Settings > API

const video = await fh.upload('movie.mp4', { title: 'My movie' }); // a path, or a File/Blob
console.log(video.file_code, video.download_url);
await fh.waitUntilReady(video.file_code);
console.log(fh.embedUrl(video.file_code));

const transfer = await fh.remoteUpload('https://example.com/video.mp4');
console.log(await fh.remoteStatus(transfer.filecode));

for await (const file of fh.iterFiles()) {
    console.log(file.file_code, file.title, file.views);
}
```

Errors throw `FileHostError` with `status` (the HTTP status) and `message`. Rate limits (429) and busy servers (503) are retried after the `Retry-After` time. Files above 64 MB are sent in resumable parts.

Uploads take `onProgress(sent, total)`, `signal` (an `AbortSignal` that cancels the upload) and `queueTimeout` (how long to wait while your encoding queue is full, default 1 hour, 0 = not at all). Files that are not videos: pass `type: 'file'` to `fileList`, `iterFiles`, `search`, `folderList` and `folderCreate`.

## Browsers

Never put your API key into a web page. Make an upload token on your server (`fh.uploadToken()`) and give the page that:

```js
import { FileHost } from './filehost.mjs';

const { token } = await (await fetch('/your-token-endpoint')).json(); // your server's uploadToken() answer
const fh = new FileHost(null, { uploadToken: token });
const video = await fh.upload(document.querySelector('input[type=file]').files[0]);
```

Such a client can only upload. A token takes videos only, unless it was made with `anyFile: true`.

Webhooks:

```js
import { verifyWebhook } from '@filehost/client';

const event = await verifyWebhook(rawBody, req.headers['x-filehost-signature'], 'whsec_...');
```

For AI agents there is an MCP server: `npx -y @filehost/mcp` (package `@filehost/mcp`).

Reference: https://filehost.net/api-docs · OpenAPI: https://filehost.net/openapi.json
