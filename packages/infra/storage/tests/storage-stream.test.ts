import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageService } from '../src/index';

// Bun's real S3 client against a small in-process S3, because what matters
// here is which parts it sends, in which order, and what it does on a refusal.
const DIR = mkdtempSync(join(tmpdir(), 'storage-stream-'));
const MB = 1024 * 1024;

let parts: Map<number, Uint8Array>;
let objects: Map<string, Uint8Array>;
let refuseUploads: boolean;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'GET') {
      const found = objects.get(url.pathname);
      return found ? new Response(found) : new Response('', { status: 404 });
    }
    if (req.method === 'DELETE') return new Response(null, { status: 204 });
    if (refuseUploads) {
      return new Response('<Error><Code>AccessDenied</Code><Message>no</Message></Error>', {
        status: 403,
      });
    }
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      return new Response(
        '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'
      );
    }
    if (req.method === 'POST') {
      const ordered = [...parts.entries()].sort(([a], [b]) => a - b).map(([, bytes]) => bytes);
      objects.set(url.pathname, Buffer.concat(ordered));
      return new Response(
        '<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>'
      );
    }
    const body = new Uint8Array(await req.arrayBuffer());
    const part = url.searchParams.get('partNumber');
    if (part) parts.set(Number(part), body);
    else objects.set(url.pathname, body);
    return new Response('', { headers: { etag: '"e"' } });
  },
});

afterAll(() => {
  server.stop(true);
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
  parts = new Map();
  objects = new Map();
  refuseUploads = false;
});

class LocalStorageService extends StorageService {
  protected override env(): NodeJS.ProcessEnv {
    return {
      S3_ACCESS_KEY_ID: 'id',
      S3_SECRET_ACCESS_KEY: 'secret',
      S3_BUCKET: 'default-bucket',
      S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
    } as unknown as NodeJS.ProcessEnv;
  }
}

function stage(name: string, size: number): { path: string; bytes: Uint8Array; sha256: string } {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + (i >> 13)) & 0xff;
  const path = join(DIR, name);
  writeFileSync(path, bytes);
  return { path, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('writeFile and digest', () => {
  test('a file larger than one part arrives whole and in order', async () => {
    const file = stage('large', 17 * MB + 5);
    const storage = new LocalStorageService();

    await storage.writeFile('a.dump', file.path, 'application/octet-stream', { bucket: 'archive' });

    expect(parts.size).toBeGreaterThan(1);
    expect([...objects.keys()]).toEqual(['/archive/a.dump']);
    expect(await storage.digest('a.dump', { bucket: 'archive' })).toEqual({
      bytes: file.bytes.byteLength,
      sha256: file.sha256,
    });
  });

  test('a file smaller than one part arrives whole', async () => {
    const file = stage('small', 1234);
    const storage = new LocalStorageService();

    await storage.writeFile('b.dump', file.path, 'application/octet-stream');

    expect(await storage.digest('b.dump')).toEqual({ bytes: 1234, sha256: file.sha256 });
  });

  test('a refused upload rejects and stores nothing', async () => {
    const file = stage('refused', 17 * MB);
    refuseUploads = true;

    await expect(
      new LocalStorageService().writeFile('c.dump', file.path, 'application/octet-stream')
    ).rejects.toThrow();
    expect(objects.size).toBe(0);
  });

  test('digest of a missing object rejects', async () => {
    await expect(new LocalStorageService().digest('missing.dump')).rejects.toThrow();
  });

  test('a traversal key is refused before anything is read', async () => {
    await expect(
      new LocalStorageService().writeFile('../x', join(DIR, 'nothing'), 'text/plain')
    ).rejects.toThrow(/invalid write key/);
  });
});
