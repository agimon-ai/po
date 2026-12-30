import { mkdtemp, rm, readFile, writeFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { probeInteractionCoverage, takeScreenshot } from '../../src/utils/screenshot';
import { declaredFixture, resolvePlan } from '../../src/utils/interactionPlan';
import { ViteReactBundlerService } from '../../src/services/BundlerService';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { ComponentRendererService } from '../../src/services/ComponentRendererService';
import type { CaptureHooks } from '../../src/utils/interactionCapture';

let browser: Browser, url: string, directory: string;
const requests: string[] = [];
const server = createServer((req, res) => {
  requests.push(req.method + ' ' + req.url);
  if (req.url === '/redirect.png') {
    res.writeHead(302, { location: '/leak.png' }).end();
    return;
  }
  if (req.url === '/style.css') {
    res.setHeader('content-type', 'text/css');
    res.end('button:hover{background:red}');
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(`<script>console.error("credential");console.error("token=abc123");</script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="https://fonts.example.org/font.css?secret=abc"><div id="root"><button id="fixed" aria-pressed="true">Fixed</button><button id="plain">Plain</button><button onclick="this.innerText='Changed'">Change</button><button id="write" onclick="for(const method of ['POST','PATCH','PUT','DELETE'])fetch('/post',{method});window.open('/popup');new WebSocket('ws://'+location.host+'/socket')">Write</button></div>
 <img src='/redirect.png'><img src='/api'><img src='/api/remove.png'><img src='/redirect.png?leak=1'><script src='/api/remove.js'></script><script src='/api/remove.json'></script><link rel='stylesheet' href='/api/remove.css'><script> navigator.serviceWorker.register('/sw.js');fetch('/api');</script>`);
});
server.on('upgrade', (_, socket) => {
  requests.push('upgrade');
  socket.destroy();
});
beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'interactions-'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/';
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  server.close();
  await rm(directory, { recursive: true, force: true });
});
const electron = vi.fn(async () => ({ png: '' }));
function capture(input: unknown, hooks: CaptureHooks = {}, selector?: string) {
  return takeScreenshot({
    host: createNodeStyleSystemHost(),
    url,
    output: path.join(directory, 'rest.png'),
    sharedBrowser: async () => browser,
    capturePage: electron,
    waitTime: 0,
    selector,
    capture: { plan: resolvePlan(input)!, previewAssets: ['/style.css', '/redirect.png'], ...hooks },
  });
}
it('isolates Chromium before loading, fences requests and records real target-specific deltas', async () => {
  const { capture: result, imagePath } = await capture(
    {
      steps: [
        { action: 'toggle', selector: '#fixed' },
        { action: 'click', selector: '#plain' },
        { action: 'click', role: 'button', accessibleName: 'Change' },
        { action: 'click', selector: '#write' },
        { action: 'click', selector: '#absent' },
      ],
    },
    { redactText: (s) => s.replace('credential', 'hidden') },
  );
  expect(electron).not.toHaveBeenCalled();
  expect([...requests].sort()).toEqual(['GET /', 'GET /redirect.png', 'GET /style.css']);
  expect(result?.incompleteEvidence).toContainEqual(
    expect.objectContaining({ kind: 'font-blocked', url: 'https://fonts.example.org/font.css' }),
  );
  expect(JSON.stringify(result)).not.toContain('credential');
  expect(result?.frameManifest[0]?.consoleErrors).toContain('hidden');
  expect(result?.frameManifest.map((f) => f.stepOutcome)).toEqual([
    'captured',
    'pinned-state',
    'no-op',
    'captured',
    'blocked-side-effect',
    'missing-target',
  ]);
  expect(result?.frameManifest[0]?.path).toBe(imagePath);
  expect((await readFile(imagePath)).length).toBeGreaterThan(100);
  expect(result?.frameManifest[1]?.targetIdentity?.bbox.every((v) => v >= 0 && v <= 1)).toBe(true);
  expect(result?.frameManifest[1]?.stepDescriptor.targetElementRef).not.toBe(
    result?.frameManifest[2]?.stepDescriptor.targetElementRef,
  );
  expect(browser.contexts()).toHaveLength(0);
});
it('bounds probes without activating controls', async () => {
  const result = (await capture('safe-auto')).capture!;
  expect(result.frameManifest.at(-1)?.reducedMotionRespected).toBeUndefined();
  expect(result.frameManifest.length).toBeLessThanOrEqual(8);
  expect(result.frameManifest.map((f) => f.label)).toContain('reducedMotion');
  expect(JSON.stringify(result)).not.toContain('Changed');
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(65536);
});
it('extracts only literal declared steps and rejects unsafe plans before opening a page', async () => {
  const source =
    "export const Story={parameters:{po:{interactions:[{action:'click',selector:'#plain'}]}},play(){throw Error()}}";
  const host = createNodeStyleSystemHost();
  const fixture = declaredFixture(source, 'Story', host);
  expect(resolvePlan('declared-fixture', fixture)?.steps).toHaveLength(1);
  expect(() => declaredFixture(source.replace("'#plain'", 'bad()'), 'Story', host)).toThrow();
  expect(() => resolvePlan({ steps: Array(8).fill({ action: 'click', selector: '#x' }) })).toThrow();
  expect(() => resolvePlan({ steps: [{ action: 'click', selector: 'a >> text=Go' }] })).toThrow();
  expect(resolvePlan('off')).toBeUndefined();
});
it('closes the isolated context on cancellation', async () => {
  const controller = new AbortController();
  await expect(
    capture('safe-auto', { signal: controller.signal, onStepsStarted: () => controller.abort() }),
  ).rejects.toThrow();
  expect(browser.contexts()).toHaveLength(0);
});
it('runs the extracted fixture inside a selector crop and redacts standalone telemetry', async () => {
  const plan = resolvePlan(
    'declared-fixture',
    declaredFixture(
      "export const Example = {parameters:{po:{interactions:{steps:[{action:'hover',selector:'#plain'}]}}}}",
      'Example',
      createNodeStyleSystemHost(),
    ),
  )!;
  const provider = vi.fn();
  const result = await takeScreenshot({
    host: createNodeStyleSystemHost(),
    url,
    selector: '#plain',
    output: path.join(directory, 'fixture.png'),
    sharedBrowser: async () => browser,
    waitTime: 0,
    capture: {
      plan,
      touch: true,
      previewAssets: ['/style.css'],
      captureProvider:
        () =>
        async ({ runDefault }) => {
          provider();
          await runDefault();
        },
    },
  });
  expect(provider).toHaveBeenCalledOnce();
  expect(result.capture?.capturePolicy).toBe('declared-fixture');
  expect(result.capture?.frameManifest.map((f) => f.stepOutcome)).toEqual(['captured', 'captured']);
  expect(result.capture?.frameManifest[0]?.descriptors[0]).toMatchObject({ bbox: [0, 0, 1, 1], undersized: true });
  expect(result.width).toBeLessThan(100);
  expect(JSON.stringify(result)).not.toContain('abc123');
});
it('reports unavailable Chromium before capture and leaves the legacy Electron path alone', async () => {
  const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('missing'));
  try {
    expect(await probeInteractionCoverage()).toBe('unsupported');
  } finally {
    launch.mockRestore();
  }
  const png = Buffer.alloc(24);
  png.writeUInt32BE(31, 16);
  png.writeUInt32BE(42, 20);
  const result = await takeScreenshot({
    host: createNodeStyleSystemHost(),
    url,
    output: path.join(directory, 'static.png'),
    capturePage: async () => ({ png: png.toString('base64') }),
  });
  expect(result).toMatchObject({ width: 31, height: 42 });
  expect(result.capture).toBeUndefined();
});
it('scopes CSS and role actions and Tab evidence to the crop', async () => {
  const provider = vi.fn();
  const result = await capture(
    {
      steps: [
        { action: 'click', selector: '#fixed' },
        { action: 'click', role: 'button', accessibleName: 'Change' },
      ],
    },
    { captureProvider: () => provider },
    '#plain',
  );
  expect(provider).not.toHaveBeenCalled();
  expect(result.capture?.frameManifest.slice(1).map((f) => f.stepOutcome)).toEqual([
    'missing-target',
    'missing-target',
  ]);
  const auto = await capture('safe-auto', {}, '#plain');
  expect(auto.capture?.frameManifest.find((f) => f.label === 'Tab')?.targetIdentity?.selector).toBe('#plain');
});
it('detects non-pixel computed style and animation deltas after hover without a DOM mutation', async () => {
  const result = await capture(
    {
      steps: [
        { action: 'hover', selector: '#plain' },
        { action: 'click', selector: '#plain' },
        { action: 'toggle', selector: '#plain' },
        { action: 'click', selector: '#plain' },
      ],
    },
    {
      captureProvider:
        () =>
        async ({ target, step, runDefault }) => {
          await runDefault();
          await target!.evaluate((el, action) => {
            if (action === 'hover') (document.styleSheets[0] as CSSStyleSheet).insertRule('#plain {opacity:0}');
            else if (el.getAnimations().length)
              (document.styleSheets[0] as CSSStyleSheet).insertRule('#plain {position:relative;left:0.1px}');
            else if (action === 'click')
              (document.styleSheets[0] as CSSStyleSheet).insertRule('#plain {transform:translate(0)}');
            else el.animate([{ opacity: 0 }, { opacity: 0 }], 10000);
          }, step.action);
        },
    },
  );
  const frames = result.capture!.frameManifest.slice(2);
  expect(frames.map((f) => f.stepOutcome)).toEqual(['captured', 'captured', 'captured']);
  expect(new Set(frames.map((f) => f.sha256)).size).toBe(1);
  expect(frames[2]?.descriptors[1]?.bbox).not.toEqual(frames[1]?.descriptors[1]?.bbox);
});
it('compares motion with a real baseline, including unchanged and disabled motion', async () => {
  for (const reduce of [false, true]) {
    const result = await capture('safe-auto', {
      captureProvider:
        () =>
        async ({ page, step, runDefault }) => {
          if (step.action === 'Tab')
            await page.addStyleTag({
              content:
                '@keyframes pulse {to{opacity:.9}} #plain{animation:pulse 10s infinite}' +
                (reduce ? '@media(prefers-reduced-motion:reduce){#plain{animation:none}}' : ''),
            });
          await runDefault();
        },
    });
    expect(result.capture?.frameManifest.at(-1)?.reducedMotionRespected).toBe(reduce);
  }
});
it('mounts a real Vite preview through the interaction fence', async () => {
  const app = await mkdtemp(path.resolve('.interaction-'));
  try {
    const filePath = path.join(app, 'Button.stories.tsx');
    await writeFile(path.join(app, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
    await writeFile(path.join(app, 'story.css'), 'button{background-image:url("/api/remove.png")}');
    await writeFile(
      filePath,
      "import React from 'react';import icon from './icon.svg';import './story.css';export default {title:'Button'};export const Default={render:()=> <button>Vite<img src={icon}/></button>}",
    );
    const renderer = new ComponentRendererService({ type: 'tailwind', cssFiles: [] }, app, {
      host: createNodeStyleSystemHost(),
      bundlerFactory: () => new ViteReactBundlerService({}, undefined, createNodeStyleSystemHost()),
      sharedBrowser: async () => browser,
      temporaryDirectory: await realpath(directory),
    });
    const result = await renderer.renderComponent(
      {
        title: 'Button',
        filePath,
        fileHash: 'test',
        tags: [],
        stories: ['Default'],
        storyExports: ['Default'],
        meta: { title: 'Button' },
      },
      { capture: { plan: resolvePlan('safe-auto')! } },
    );
    expect(result.capture?.frameManifest[0]?.descriptors[0]?.accessibleName).toBe('Vite');
    expect(result.capture?.incompleteEvidence.map((asset) => new URL(asset.url).pathname)).toEqual(['/api/remove.png']);
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});
