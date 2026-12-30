import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'tsdown';

// Browser asset acceptance only. This does not stand in for Release native WebView acceptance.
const root = fileURLToPath(new URL('../', import.meta.url));
const tooling = createRequire(new URL('../../../tooling/style-system/package.json', import.meta.url));
const { chromium } = tooling('playwright');
const temporary = await mkdtemp(join(tmpdir(), 'po-rich-check-'));
let browser;
try {
  await build({
    entry: { documents: join(root, 'src/components/richActivity/offlineDocuments.ts') },
    outDir: temporary,
    format: 'esm',
    platform: 'node',
    dts: false,
    sourcemap: false,
  });
  const { terminalDocument, mediaDocument, mcpAppHostDocument } = await import(
    pathToFileURL(join(temporary, 'documents.mjs'))
  );
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const requests = [];
  await page.route('**/*', (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  const theme = {
    colors: { panel: 'white', bg: 'white', deep: 'black', text: 'white', selected: 'green', border: 'grey' },
  };
  await page.setContent(terminalDocument('local-session', theme));
  await page.evaluate(() => {
    window.ReactNativeWebView = {
      postMessage: (text) => {
        window.lastInput = text;
      },
    };
  });
  // Split UTF-8 remains bytes all the way into xterm, ANSI changes cells rather than appearing literally.
  await page.evaluate(() => {
    window.poTerminal.write('4g==');
    window.poTerminal.write('gqw=');
    window.poTerminal.write('G1szMW1SRUQbWzBt');
  });
  await page.waitForFunction(() => terminal.buffer.active.getLine(0)?.translateToString(true) === '€RED');
  assert.equal(await page.evaluate(() => terminal.buffer.active.getLine(0).getCell(1).isFgPalette()), true);
  await page.evaluate(() => window.poTerminal.focus());
  await page.keyboard.type('hello');
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.lastInput)), {
    type: 'input',
    session: 'local-session',
    text: 'o',
  });
  await page.evaluate(() => window.poTerminal.reset());
  await page.waitForFunction(() => terminal.buffer.active.getLine(0)?.translateToString(true) === '');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction 7 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents 6 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Type /Action /S /JavaScript /JS (globalThis.pdfExecuted = true) >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  await page.setContent(mediaDocument('application/pdf', Buffer.from(pdf).toString('base64'), theme));
  await page.waitForFunction(() => document.getElementById('count').textContent === '1 / 2');
  assert.equal(await page.evaluate(() => globalThis.pdfExecuted), undefined);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('count').textContent === '2 / 2');
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('count').textContent === '1 / 2');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await page.waitForFunction(() => !document.getElementById('zoomIn').disabled);
  assert.ok(await page.evaluate(() => document.querySelector('canvas').width > 366));

  const wav = Buffer.alloc(44 + 8000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  wav.fill(128, 44);
  await page.setContent(mediaDocument('audio/wav', wav.toString('base64'), theme));
  await page.waitForFunction(() => document.querySelector('audio').readyState >= 1);
  await page.evaluate(() => document.querySelector('audio').play());
  await page.waitForFunction(() => document.querySelector('audio').currentTime > 0);
  await page.evaluate(() => document.querySelector('audio').pause());
  assert.equal(await page.evaluate(() => document.querySelector('audio').paused), true);
  const videoBytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d');
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks = [];
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.start();
    context.fillRect(0, 0, 32, 32);
    await new Promise((resolve) => setTimeout(resolve, 100));
    context.clearRect(0, 0, 32, 32);
    await new Promise((resolve) => setTimeout(resolve, 400));
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    return btoa(String.fromCharCode(...new Uint8Array(await new Blob(chunks).arrayBuffer())));
  });
  await page.setContent(mediaDocument('video/webm', videoBytes, theme));
  await page.waitForFunction(() => document.querySelector('video').readyState >= 1);
  await page.evaluate(() => document.querySelector('video').play());
  await page.waitForFunction(() => document.querySelector('video').currentTime > 0);
  await page.evaluate(() => document.querySelector('video').pause());
  assert.equal(await page.evaluate(() => document.querySelector('video').paused), true);
  const messages = [];
  await page.exposeFunction('nativeMessage', (text) => messages.push(JSON.parse(text)));
  const token = 'browser-only-test-token';
  const config = {
    token,
    platform: 'android',
    toolCallId: 'fixed-call',
    savedState: null,
    hostOrigin: 'https://po.example.com',
    theme: 'light',
    locale: 'en-US',
    data: {
      html: '<p>Offline App</p>',
      protocol: 'openai',
      resourceMeta: {},
      args: {},
      result: { content: [] },
      tool: { name: 'test', description: '', inputSchema: { type: 'object' }, _meta: {} },
      readOnly: true,
    },
  };
  async function loadApp(next, unsupported = false) {
    messages.length = 0;
    // The mock bridge is installed before the trusted bundle runs.
    const html = mcpAppHostDocument(next).replace(
      '<body>',
      `<body><script>${unsupported ? 'delete HTMLIFrameElement.prototype.csp;' : ''}window.nativeMessages=[];window.ReactNativeWebView={postMessage:text=>{window.nativeMessages.push(JSON.parse(text));window.nativeMessage(text)}};document.currentScript.remove();</script>`,
    );
    await page.setContent(html);
  }
  await loadApp(config);
  await page.waitForFunction(() => window.nativeMessages.some((message) => message.type === 'ready'));
  assert.ok(
    messages.some((message) => message.type === 'ready'),
    JSON.stringify(messages),
  );
  assert.ok(messages.every((message) => message.token === token));
  assert.equal(await page.evaluate(() => window.poMcpConfig), undefined);
  assert.equal(await page.evaluate((secret) => document.documentElement.outerHTML.includes(secret), token), false);
  const inner = page
    .frames()
    .find((frame) => frame !== page.mainFrame() && frame.parentFrame()?.parentFrame() === page.mainFrame());
  assert.ok(inner, 'App inner frame is mounted');
  assert.equal(await inner.evaluate((secret) => document.documentElement.outerHTML.includes(secret), token), false);
  await inner.evaluate(() => {
    location.href = 'about:blank';
  });
  await page.waitForFunction(() => window.nativeMessages.some((message) => message.type === 'revoked'));
  assert.ok(
    messages.some((message) => message.type === 'revoked'),
    JSON.stringify(messages),
  );

  const mcpHtml = `<script>
    window.addEventListener('message', event => {
      if(event.data?.id === 1 && event.data?.result) parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'}, '*');
    });
    parent.postMessage({jsonrpc:'2.0',id:1,method:'ui/initialize',params:{protocolVersion:'2026-01-26',appInfo:{name:'Test',version:'1'},appCapabilities:{}}}, '*');
  </script>`;
  await loadApp({ ...config, data: { ...config.data, protocol: 'mcp', html: mcpHtml } });
  await page.waitForFunction(() => window.nativeMessages.some((message) => message.type === 'ready'));
  assert.ok(
    messages.some((message) => message.type === 'ready'),
    JSON.stringify(messages),
  );
  assert.ok(messages.every((message) => message.token === token));
  await loadApp(config, true);
  await page.waitForFunction(() => window.nativeMessages.some((message) => message.type === 'unsupported'));
  assert.equal(await page.locator('iframe').count(), 0);
  assert.ok(messages.every((message) => message.token === token));
  assert.deepEqual(failures, []);
  assert.deepEqual(requests, []);
  process.stdout.write(
    'PASS: offline xterm UTF-8/ANSI/input/reset; PDF render/paging/zoom/no embedded JS; WAV/WebM playback/pause; MCP/OpenAI startup, token isolation, reload revocation; zero network requests. Browser only, native Release remains unverified.\n',
  );
} finally {
  await browser?.close();
  await rm(temporary, { recursive: true, force: true });
}
