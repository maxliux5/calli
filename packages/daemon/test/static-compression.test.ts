import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createHttpServer } from '../src/http.js';

const source = `console.log("static compression fixture");\n${'// padding so this asset passes the one-kilobyte threshold\n'.repeat(40)}`;

async function fixture(t: any, withIndex = true) {
  const webDir = mkdtempSync(join(tmpdir(), 'calli-static-'));
  mkdirSync(join(webDir, 'assets'));
  if (withIndex) writeFileSync(join(webDir, 'index.html'), '<!doctype html><div>index</div>');
  const server = createHttpServer({ manager: {} as any, token: 'static-token', webDir, version: 'test' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(webDir, { recursive: true, force: true });
  });
  const request = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  return { webDir, request };
}

test('static compression: br/gzip/identity, HEAD and immutable cache headers', async t => {
  const { webDir, request } = await fixture(t);
  const file = join(webDir, 'assets', 'index-abc123.js');
  writeFileSync(file, source);
  const path = '/assets/index-abc123.js';

  const br = await request(path, { 'Accept-Encoding': 'gzip, br' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.ok(br.body.length < Buffer.byteLength(source));
  assert.equal(brotliDecompressSync(br.body).toString(), source);

  const gzip = await request(path, { 'Accept-Encoding': 'gzip' });
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.equal(Number(gzip.headers['content-length']), gzip.body.length);
  assert.equal(gunzipSync(gzip.body).toString(), source);

  // An explicit q=0 for br must not be overridden by the server's preference.
  const noBr = await request(path, { 'Accept-Encoding': 'br;q=0, gzip;q=1' });
  assert.equal(noBr.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(noBr.body).toString(), source);

  const identity = await request(path);
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.equal(identity.headers.vary, 'Accept-Encoding');
  assert.equal(Number(identity.headers['content-length']), identity.body.length);
  assert.equal(identity.body.toString(), source);

  const head = await request(path, { 'Accept-Encoding': 'gzip, br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-encoding'], 'br');
  assert.equal(Number(head.headers['content-length']), br.body.length);
  assert.equal(head.body.length, 0);

  // Rebuilding the same hashed-looking path with a new mtime invalidates the compressed entry.
  const changed = source.replace('static compression fixture', 'changed build');
  writeFileSync(file, changed);
  const future = new Date(Date.now() + 10_000);
  utimesSync(file, future, future);
  const rebuilt = await request(path, { 'Accept-Encoding': 'br' });
  assert.equal(brotliDecompressSync(rebuilt.body).toString(), changed);
});

test('static compression leaves images, fonts and small files uncompressed', async t => {
  const { webDir, request } = await fixture(t);
  const bytes = Buffer.alloc(8192, 7);
  for (const name of ['picture.png', 'font.woff2']) {
    writeFileSync(join(webDir, 'assets', name), bytes);
    const res = await request(`/assets/${name}`, { 'Accept-Encoding': 'br, gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined, name);
    assert.deepEqual(res.body, bytes, name);
    assert.equal(res.headers.vary, undefined, name);
  }
  writeFileSync(join(webDir, 'assets', 'small.js'), 'console.log("tiny")');
  const small = await request('/assets/small.js', { 'Accept-Encoding': 'br' });
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.body.toString(), 'console.log("tiny")');

  writeFileSync(join(webDir, 'index.html'), source);
  const html = await request('/', { 'Accept-Encoding': 'br' });
  assert.equal(html.headers['content-encoding'], 'br');
  assert.equal(html.headers['cache-control'], 'no-cache');
  assert.equal(brotliDecompressSync(html.body).toString(), source);
});

test('static path traversal is still rejected and a missing UI still 404s', async t => {
  const { webDir, request } = await fixture(t, false);
  const secret = join(dirname(webDir), `calli-static-secret-${process.pid}.txt`);
  writeFileSync(secret, 'outside the web root');
  t.after(() => rmSync(secret, { force: true }));
  const traversal = await request(`/%2e%2e%2f${encodeURIComponent(secret.slice(secret.lastIndexOf('/') + 1))}`, { 'Accept-Encoding': 'br' });
  assert.equal(traversal.status, 403);

  const missing = await request('/assets/missing.js', { 'Accept-Encoding': 'br' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.toString(), 'web UI not built');
});
