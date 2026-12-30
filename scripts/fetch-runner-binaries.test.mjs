import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { downloadAsset } from './fetch-runner-binaries.mjs';

const cacheRoot = path.join(process.cwd(), '.nx-cache', 'runner-binaries');
const HTTP_GATEWAY_TIMEOUT = 504;
const HTTP_NOT_FOUND = 404;

function target(name) {
  return { repo: 'po/retry-test', tag: 'vtest', asset: `${name}-${process.pid}.tar.gz` };
}

function cachedPath(value) {
  return path.join(cacheRoot, `${value.tag}-${value.asset}`);
}

test('Runner asset downloads retry transient failures only', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await t.test('retries a socket failure', async (t) => {
    const value = target('transient');
    const archive = 'verified archive';
    const cached = cachedPath(value);
    t.after(() => fs.rmSync(cached, { force: true }));
    t.after(() => fs.rmSync(`${cached}.partial`, { force: true }));
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('fetch failed');
      return new Response(archive);
    };

    assert.equal(await downloadAsset(value), cached);
    assert.equal(attempts, 2);
    assert.equal(fs.readFileSync(cached, 'utf8'), archive);
    assert.equal(fs.existsSync(`${cached}.partial`), false);
  });

  await t.test('removes partial output before retrying a stream failure', async (t) => {
    const value = target('stream');
    const archive = 'complete archive';
    const cached = cachedPath(value);
    t.after(() => fs.rmSync(cached, { force: true }));
    t.after(() => fs.rmSync(`${cached}.partial`, { force: true }));
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      if (attempts > 1) return new Response(archive);
      let emitted = false;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (emitted) {
              controller.error(new Error('socket closed'));
              return;
            }
            emitted = true;
            controller.enqueue(new TextEncoder().encode('partial archive'));
          },
        }),
      );
    };

    assert.equal(await downloadAsset(value), cached);
    assert.equal(attempts, 2);
    assert.equal(fs.readFileSync(cached, 'utf8'), archive);
    assert.equal(fs.existsSync(`${cached}.partial`), false);
  });

  await t.test('uses the official asset API after a release URL server failure', async (t) => {
    const value = target('api-fallback');
    const archive = 'complete API archive';
    const assetId = 42;
    const cached = cachedPath(value);
    t.after(() => fs.rmSync(cached, { force: true }));
    t.after(() => fs.rmSync(`${cached}.partial`, { force: true }));
    const browserUrl = `https://github.com/${value.repo}/releases/download/${value.tag}/${value.asset}`;
    const releaseUrl = `https://api.github.com/repos/${value.repo}/releases/tags/${value.tag}`;
    const assetUrl = `https://api.github.com/repos/${value.repo}/releases/assets/${assetId}`;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(url);
      if (url === browserUrl) return new Response(null, { status: HTTP_GATEWAY_TIMEOUT });
      if (url === releaseUrl) {
        assert.equal(init.headers.Accept, 'application/vnd.github+json');
        return Response.json({ assets: [{ name: value.asset, id: assetId, url: 'https://untrusted.invalid/asset' }] });
      }
      assert.equal(url, assetUrl);
      assert.equal(init.headers.Accept, 'application/octet-stream');
      return new Response(archive);
    };

    assert.equal(await downloadAsset(value), cached);
    assert.deepEqual(calls, [browserUrl, releaseUrl, assetUrl]);
    assert.equal(fs.readFileSync(cached, 'utf8'), archive);
    assert.equal(fs.existsSync(`${cached}.partial`), false);
  });

  await t.test('rejects malformed API asset IDs and retains the bounded original retry', async (t) => {
    const value = target('invalid-api-metadata');
    const archive = 'recovered archive';
    const cached = cachedPath(value);
    t.after(() => fs.rmSync(cached, { force: true }));
    t.after(() => fs.rmSync(`${cached}.partial`, { force: true }));
    const browserUrl = `https://github.com/${value.repo}/releases/download/${value.tag}/${value.asset}`;
    const releaseUrl = `https://api.github.com/repos/${value.repo}/releases/tags/${value.tag}`;
    const calls = [];
    let browserCalls = 0;
    globalThis.fetch = async (url) => {
      calls.push(url);
      if (url === browserUrl) {
        browserCalls += 1;
        return browserCalls === 1 ? new Response(null, { status: HTTP_GATEWAY_TIMEOUT }) : new Response(archive);
      }
      assert.equal(url, releaseUrl);
      return Response.json({ assets: [{ name: value.asset, id: '42/escape' }] });
    };

    assert.equal(await downloadAsset(value), cached);
    assert.deepEqual(calls, [browserUrl, releaseUrl, browserUrl]);
    assert.equal(fs.readFileSync(cached, 'utf8'), archive);
    assert.equal(fs.existsSync(`${cached}.partial`), false);
  });
  await t.test('does not retry a permanent HTTP failure', async (t) => {
    const value = target('not-found');
    const cached = cachedPath(value);
    t.after(() => fs.rmSync(cached, { force: true }));
    t.after(() => fs.rmSync(`${cached}.partial`, { force: true }));
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      return new Response('missing', { status: HTTP_NOT_FOUND });
    };

    await assert.rejects(downloadAsset(value), /returned 404/u);
    assert.equal(attempts, 1);
    assert.equal(fs.existsSync(cached), false);
    assert.equal(fs.existsSync(`${cached}.partial`), false);
  });
});
