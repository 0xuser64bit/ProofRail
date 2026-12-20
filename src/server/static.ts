import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { computeEtag, matchesIfNoneMatch } from './http.ts';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const SAFE_FILENAME = /^[A-Za-z0-9._-]+$/;

export interface StaticAsset {
  readonly urlPath: string;
  readonly filename: string;
  readonly contentType: string;
  readonly etag: string;
  readonly raw: Buffer;
  readonly brotli: Buffer;
  readonly gzip: Buffer;
}

export interface StaticAssets {
  readonly byPath: ReadonlyMap<string, StaticAsset>;
}

export function loadStaticAssets(uiDir: string): StaticAssets {
  const entries = readdirSync(uiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SAFE_FILENAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!entries.includes('index.html')) {
    throw new Error('UI asset directory is missing index.html');
  }
  const byPath = new Map<string, StaticAsset>();
  for (const filename of entries) {
    const contentType = CONTENT_TYPES[extname(filename).toLowerCase()];
    if (contentType === undefined) {
      continue;
    }
    const raw = readFileSync(join(uiDir, filename));
    const asset: StaticAsset = {
      urlPath: filename === 'index.html' ? '/' : `/assets/${filename}`,
      filename,
      contentType,
      etag: computeEtag(raw),
      raw,
      brotli: brotliCompressSync(raw),
      gzip: gzipSync(raw),
    };
    byPath.set(asset.urlPath, asset);
    if (filename === 'index.html') {
      byPath.set('/index.html', asset);
    }
    if (filename === 'favicon.svg') {
      byPath.set('/favicon.ico', asset);
    }
  }
  return { byPath };
}

function acceptsEncoding(header: string | undefined, encoding: 'br' | 'gzip'): boolean {
  if (header === undefined) {
    return false;
  }
  return header
    .split(',')
    .map((part) => part.trim().split(';')[0]?.trim().toLowerCase())
    .includes(encoding);
}

/** Serve a known static asset, returning false when the path is not part of the UI. */
export function serveStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  assets: StaticAssets,
): boolean {
  const asset = assets.byPath.get(pathname);
  if (asset === undefined) {
    return false;
  }
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.writeHead(405, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } }),
    );
    return true;
  }
  const headers: OutgoingHttpHeaders = {
    'Cache-Control': 'no-cache',
    ETag: asset.etag,
    Vary: 'Accept-Encoding',
  };
  if (matchesIfNoneMatch(req.headers['if-none-match'], asset.etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  let body = asset.raw;
  const acceptEncoding = req.headers['accept-encoding'];
  const encodingHeader = typeof acceptEncoding === 'string' ? acceptEncoding : undefined;
  if (acceptsEncoding(encodingHeader, 'br')) {
    body = asset.brotli;
    headers['Content-Encoding'] = 'br';
  } else if (acceptsEncoding(encodingHeader, 'gzip')) {
    body = asset.gzip;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Type'] = asset.contentType;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
  return true;
}
