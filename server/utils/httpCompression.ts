import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type express from 'express';

const gzipAsync = promisify(zlib.gzip);

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_MIME_PATTERN =
  /^(text\/|application\/(?:javascript|x-javascript|ecmascript|json|xhtml\+xml|xml|wasm)|image\/svg\+xml)/i;

export async function sendMaybeCompressed(
  req: express.Request,
  res: express.Response,
  statusCode: number,
  contentType: string,
  payload: string | Buffer
): Promise<void> {
  res.status(statusCode);
  res.setHeader('Content-Type', contentType);

  if (statusCode === 204 || statusCode === 205 || statusCode === 304) {
    res.end();
    return;
  }

  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (buf.length < MIN_COMPRESS_BYTES) {
    res.send(buf);
    return;
  }

  const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
  const mime = contentType.split(';')[0].trim().toLowerCase();

  if (!acceptEncoding.includes('gzip') || !COMPRESSIBLE_MIME_PATTERN.test(mime)) {
    res.send(buf);
    return;
  }

  try {
    const compressed = await gzipAsync(buf, { level: 4 });
    if (res.headersSent) return;
    if (compressed.length >= buf.length) {
      res.send(buf);
      return;
    }
    const existingVary = res.getHeader('Vary');
    if (typeof existingVary === 'string' && existingVary.length > 0) {
      if (!existingVary.toLowerCase().includes('accept-encoding')) {
        res.setHeader('Vary', `${existingVary}, Accept-Encoding`);
      }
    } else {
      res.setHeader('Vary', 'Accept-Encoding');
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.send(compressed);
  } catch {
    if (!res.headersSent) {
      res.send(buf);
    }
  }
}
