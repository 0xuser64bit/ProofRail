import { createHash } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import type { ZodType } from 'zod';

const MAX_BODY_BYTES = 64 * 1024;
const COMPRESSION_THRESHOLD = 1024;
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  );
}

export function computeEtag(body: Buffer | string): string {
  return `"${createHash('sha256').update(body).digest('hex').slice(0, 24)}"`;
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) {
    return false;
  }
  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const candidate of value.split(',')) {
      const trimmed = candidate.trim();
      if (trimmed === '*' || trimmed === etag || trimmed === `W/${etag}`) {
        return true;
      }
    }
  }
  return false;
}

function encodingQuality(header: string | undefined, encoding: 'br' | 'gzip'): number {
  if (header === undefined) {
    return 0;
  }
  let exact: number | null = null;
  let wildcard: number | null = null;
  for (const part of header.split(',')) {
    const segments = part.split(';');
    const name = segments[0]?.trim().toLowerCase();
    if (name === undefined || name.length === 0) {
      continue;
    }
    let quality = 1;
    for (const parameter of segments.slice(1)) {
      const [key, rawValue] = parameter.split('=');
      if (key?.trim().toLowerCase() !== 'q') {
        continue;
      }
      const parsed = Number.parseFloat(rawValue?.trim() ?? '');
      if (Number.isFinite(parsed)) {
        quality = Math.min(1, Math.max(0, parsed));
      }
    }
    if (name === encoding) {
      exact = quality;
    } else if (name === '*') {
      wildcard = quality;
    }
  }
  return exact ?? wildcard ?? 0;
}

export function selectEncoding(acceptEncoding: string | undefined): 'br' | 'gzip' | null {
  const brotli = encodingQuality(acceptEncoding, 'br');
  const gzip = encodingQuality(acceptEncoding, 'gzip');
  if (brotli <= 0 && gzip <= 0) {
    return null;
  }
  return brotli >= gzip ? 'br' : 'gzip';
}

function sendBody(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  options: {
    readonly cacheControl: string;
    readonly etag?: string;
    readonly compress?: boolean;
    readonly headers?: OutgoingHttpHeaders;
  },
): void {
  const headers: OutgoingHttpHeaders = {
    'Content-Type': contentType,
    'Cache-Control': options.cacheControl,
    ...options.headers,
  };
  if (options.etag !== undefined) {
    headers['ETag'] = options.etag;
  }
  let payload = body;
  if (options.compress === true && body.length >= COMPRESSION_THRESHOLD) {
    const acceptEncoding = req.headers['accept-encoding'];
    const encoding = selectEncoding(
      typeof acceptEncoding === 'string' ? acceptEncoding : undefined,
    );
    if (encoding === 'br') {
      payload = brotliCompressSync(body);
      headers['Content-Encoding'] = 'br';
      headers['Vary'] = 'Accept-Encoding';
    } else if (encoding === 'gzip') {
      payload = gzipSync(body);
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = payload.length;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(payload);
  }
}

export function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
  options: { readonly cacheable?: boolean } = {},
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const cacheControl = options.cacheable === true ? 'no-cache' : 'no-store';
  if (options.cacheable === true) {
    const etag = computeEtag(body);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        Vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }
    sendBody(req, res, status, body, JSON_CONTENT_TYPE, {
      cacheControl,
      etag,
      compress: true,
    });
    return;
  }
  sendBody(req, res, status, body, JSON_CONTENT_TYPE, {
    cacheControl,
    compress: true,
  });
}

export function sendError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  const payload =
    details === undefined ? { error: { code, message } } : { error: { code, message, details } };
  sendJson(req, res, status, payload);
}

export function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  headers: OutgoingHttpHeaders = {},
  options: { readonly compress?: boolean } = {},
): void {
  sendBody(req, res, status, body, contentType, {
    cacheControl: 'no-store',
    headers,
    compress: options.compress === true,
  });
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentTypeHeader = req.headers['content-type'];
  const mediaType =
    typeof contentTypeHeader === 'string'
      ? (contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '')
      : '';
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    }
    chunks.push(buffer);
  }
  if (total === 0) {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
}

export function assertSameOrigin(req: IncomingMessage): void {
  const fetchSite: unknown = req.headers['sec-fetch-site'];
  let fetchSiteValue: string | undefined;
  if (typeof fetchSite === 'string') {
    fetchSiteValue = fetchSite;
  } else if (Array.isArray(fetchSite) && typeof fetchSite[0] === 'string') {
    fetchSiteValue = fetchSite[0];
  }
  if (fetchSiteValue?.trim().toLowerCase() === 'cross-site') {
    throw new HttpError(403, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-origin requests are not allowed');
  }
  const origin = req.headers.origin;
  if (origin === undefined) {
    return;
  }
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') {
    throw new HttpError(403, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-origin requests are not allowed');
  }
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    throw new HttpError(403, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-origin requests are not allowed');
  }
  if (originHost !== host.toLowerCase()) {
    throw new HttpError(403, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-origin requests are not allowed');
  }
}

export function parseBodyWithSchema<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      field: issue.path.map(String).join('.') || 'body',
      message: issue.message,
    }));
    throw new HttpError(400, 'VALIDATION_FAILED', 'Request validation failed', details);
  }
  return result.data;
}

export function parseQueryWithSchema<T>(schema: ZodType<T>, searchParams: URLSearchParams): T {
  const raw: Record<string, string> = {};
  for (const [key, value] of searchParams) {
    if (!(key in raw)) {
      raw[key] = value;
    }
  }
  return parseBodyWithSchema(schema, raw);
}
