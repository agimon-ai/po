import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { globalPoConfigDirectory } from '@agimon-ai/po-config';
import { expect, test } from '@playwright/test';

import { cliHost } from '../../src/bin/hostBootstrap';
import { packageRootFor } from '../system/packageMatrix';
import { writeMinimalPoRepository } from '../system/packHelpers';
import { startScriptedModel } from '../system/support/scriptedModel';

const repository = path.resolve(import.meta.dirname, '../../../../..');
const cli = path.join(repository, 'packages/cli/po-cli/dist/bin/cli.mjs');
const execute = promisify(execFile);

// This is deliberately the production owner, not the cockpit admission double.
test('activates a fixture App from a real admitted conversation tool call', async ({ page }, testInfo) => {
  test.setTimeout(600_000);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'po-conversation-app-'));
  const root = path.join(temporary, 'repo');
  const home = path.join(temporary, 'home');
  const agent = path.join(home, '.po/agent');
  const exportedHtml = path.join(temporary, 'exported-widget.html');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(agent, { recursive: true });
  const model = await startScriptedModel([
    { toolCalls: [{ id: 'fixture-standard', name: 'fixture_standard', arguments: {} }] },
    { content: 'Conversation App completed.' },
    { toolCalls: [{ id: 'fixture-legacy', name: 'fixture_legacy', arguments: {} }] },
    { content: 'Legacy App completed.' },
    { toolCalls: [{ id: 'fixture-widget', name: 'fixture_po_widget', arguments: {} }] },
    { content: 'Exported widget completed.' },
    { content: 'Approved follow-up completed.' },
  ]);
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (/^(PO_|PO_PI_|AGENT_HARNESS_|PI_SUBAGENT_)/u.test(key)) delete environment[key];
  }
  Object.assign(environment, {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent,
    PO_WEB_PACKAGE_ROOT: path.join(repository, 'packages/clients/po-web'),
  });
  let server: ReturnType<typeof spawn> | undefined;
  let web: ReturnType<typeof spawn> | undefined;
  let diagnostics = '';
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.stack ?? error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') browserErrors.push(message.text());
  });
  try {
    const options = { cwd: root, env: environment, maxBuffer: 16 * 1024 * 1024 };
    await execute(process.execPath, [cli, 'init'], options);
    writeMinimalPoRepository(root);
    fs.writeFileSync(
      path.join(agent, 'models.json'),
      JSON.stringify({
        providers: {
          scripted: {
            baseUrl: model.baseUrl,
            apiKey: 'scripted-test',
            api: 'openai-completions',
            models: [
              {
                id: 'scripted',
                name: 'Scripted',
                reasoning: false,
                input: ['text'],
                contextWindow: 262144,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
    );
    const modes = fs
      .readFileSync(path.join(import.meta.dirname, '../fixtures/repository/.po/presets.yaml'), 'utf8')
      // Autocompact is supplied by the host, not a local feature package.
      .replace('    - "@agimon-ai/po-autocompact"', '')
      .replace(/"(@agimon-ai\/po-[a-z-]+)"/gu, (_match, name: string) => JSON.stringify(packageRootFor(name)));
    // Remove the minimal fixture's empty preset so the workspace inherits MCP from home.
    fs.unlinkSync(path.join(root, '.po/presets.yaml'));
    fs.writeFileSync(path.join(globalPoConfigDirectory(home, undefined, cliHost.path), 'presets.yaml'), modes);
    fs.writeFileSync(
      path.join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [path.join(repository, 'packages/default/po-mcp/tests/fixtures/mcpAppsServer.mjs'), exportedHtml],
          },
        },
      }),
    );
    await execute(process.execPath, [cli, 'sync', '--global', '--json'], options);
    await execute(process.execPath, [cli, 'sync', '--json'], options);
    // Sync ensures one MCP app build and one web build under the global home, each keyed by content.
    const builds = (kind: string) => path.join(globalPoConfigDirectory(home, undefined, cliHost.path), 'build', kind);
    const [appKey] = fs.readdirSync(builds('mcp-app')).filter((name) => !name.startsWith('.'));
    if (!appKey) throw new Error('Sync did not build the MCP app');
    fs.copyFileSync(path.join(builds('mcp-app'), appKey, 'index.html'), exportedHtml);
    const token = 'conversation-app-test-token';
    const tokenFile = path.join(temporary, 'token');
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('Missing reserved port');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
    server = spawn(
      process.execPath,
      [
        path.join(repository, 'packages/cli/po-cli/dist/bin/serve.mjs'),
        '--auth-token-file',
        tokenFile,
        '--web',
        String(port),
        '--session-id',
        'conversation-app',
        '--',
        '--provider',
        'scripted',
        '--no-agents',
        '--model',
        'scripted',
      ],
      { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    server.stdout?.on('data', (chunk: Buffer) => {
      diagnostics += chunk.toString();
    });
    server.stderr?.on('data', (chunk: Buffer) => {
      diagnostics += chunk.toString();
    });
    await expect
      .poll(
        () => {
          if (server?.exitCode !== null) throw new Error(`Production server exited: ${diagnostics}`);
          return diagnostics;
        },
        { timeout: 120_000 },
      )
      .toMatch(/protocol on http:\/\/[^\s]+\r?\n/u);
    const webKey = fs
      .readdirSync(builds('web'))
      .find((name) => fs.existsSync(path.join(builds('web'), name, 'build.json')));
    if (!webKey) throw new Error('Sync did not build the web assets');
    const webDirectory = path.join(builds('web'), webKey, 'web');
    const ready = /serving browser assets at (http:\/\/[^\s]+)\r?\n/u;
    let webDiagnostics = '';
    web = spawn(
      process.execPath,
      [
        path.join(repository, 'packages/clients/po-web/dist/bin/serve.mjs'),
        '--port',
        '0',
        '--assets',
        webDirectory,
        '--headless-url',
        `http://127.0.0.1:${port}`,
        '--headless-token',
        token,
      ],
      { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    web.stderr?.on('data', (chunk: Buffer) => {
      webDiagnostics += chunk.toString();
    });
    await expect
      .poll(
        () => {
          if (web?.exitCode !== null) throw new Error(`Web client exited: ${webDiagnostics}`);
          return webDiagnostics;
        },
        { timeout: 30_000 },
      )
      .toMatch(ready);
    const url = ready.exec(webDiagnostics)?.[1];
    if (!url) throw new Error('Missing browser URL');
    await page.goto(url);
    await page.getByRole('button', { name: /untitled · Ready when you are/u }).click();
    const composer = page.getByTestId('composer-input');
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    // Request discovery after the host has committed its initial selection.
    await composer.fill('/mcp reload');
    await page.getByTestId('composer-send').click();
    await expect(page.getByText('Reconnecting MCP servers.').first()).toBeVisible({ timeout: 15_000 });
    await composer.fill('/mcp connect fixture');
    await page.getByTestId('composer-send').click();
    await expect(page.getByText(/fixture: connected/iu).first()).toBeVisible({ timeout: 15_000 });
    if (await page.getByText(/fixture: connected · 0 tools/iu).count()) {
      await composer.fill('/mcp connect fixture');
      await page.getByTestId('composer-send').click();
    }
    await expect(page.getByText(/fixture: connected · [1-9]/iu).first()).toBeVisible({ timeout: 15_000 });
    await composer.fill('Show the standard fixture App.');
    await page.getByTestId('composer-send').click();
    const requests = await model.waitForRequests(2, 60_000).catch(async (error: unknown) => {
      throw new Error(`${String(error)}\n\nUI: ${await page.locator('body').innerText()}\n\nServer: ${diagnostics}`, {
        cause: error,
      });
    });
    expect(requests[0]?.toolNames).toContain('fixture_standard');
    expect(requests[0]?.toolNames).not.toContain('fixture_app_data');
    expect(JSON.stringify(requests[1]?.messages)).toContain('public result');
    expect(JSON.stringify(requests[1]?.messages)).not.toContain('private-sentinel');
    const preview = (tool: string) =>
      page.getByRole('group', { name: 'Output previews' }).filter({ hasText: tool + ' MCP App' });
    const standardCard = preview('fixture_standard');
    const standard = standardCard.frameLocator('iframe').frameLocator('iframe');
    await expect(standard.getByText('Deterministic App fixture')).toBeVisible({ timeout: 30_000 });
    await expect(standardCard.getByText('Read-only MCP App', { exact: true })).toBeVisible();
    await expect(standard.locator('#result')).toContainText('"invocations":1');
    await expect(standard.locator('#result')).toContainText('private-sentinel');
    // The result stays behind the toggle while the App renders it.
    await page.getByRole('button', { name: /View activity.*fixture_standard/u }).click();
    const detail = page.locator('[data-tool-name="fixture_standard"]');
    await expect(detail.getByTestId('tool-result-mcp')).toHaveCount(0);
    await detail.getByRole('button', { name: 'expand', exact: true }).click();
    await expect(detail.getByTestId('tool-result-mcp')).toContainText('public result');
    await page.keyboard.press('Escape');
    const initialTheme = await standard.locator('html').getAttribute('data-theme');
    expect(initialTheme === 'light' || initialTheme === 'dark').toBe(true);
    await expect(standard.locator('html')).toHaveClass(new RegExp(`\\b${String(initialTheme)}\\b`, 'u'));
    const nextTheme = initialTheme === 'dark' ? 'light' : 'dark';
    await page.evaluate((theme) => {
      document.documentElement.style.colorScheme = theme;
    }, nextTheme);
    await expect(standard.locator('html')).toHaveAttribute('data-theme', nextTheme);
    await expect(standard.locator('html')).toHaveClass(new RegExp(`\\b${nextTheme}\\b`, 'u'));
    await standard.getByRole('button', { name: 'Call data' }).click();
    await expect(standard.locator('#result')).toContainText('Enable interactions');
    await expect(page.getByTestId('dialog-confirm')).toHaveCount(0);
    await standardCard.getByRole('button', { name: 'Enable interactions' }).click();
    await expect(page.getByText('Enable fixture App interactions?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    await expect(standardCard.getByText('Interactions enabled. Tool calls still ask.', { exact: true })).toBeVisible();
    await standard.getByRole('button', { name: 'Call data' }).click();
    await expect(page.getByText('Allow fixture App to call app_data?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    await expect(standard.locator('#result')).toContainText('"value":7');
    await expect(standard.locator('#result')).toContainText('"invocations":2');
    await expect(standard.locator('#bridge')).toHaveText('object');
    await standard.getByRole('button', { name: 'Use openai bridge' }).click();
    await expect(page.getByText('Allow fixture App to call app_data?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    await expect(standard.locator('#result')).toContainText('"value":7');
    await expect(standard.locator('#result')).toContainText('"invocations":3');
    // A standard App's own call never replaces the rendered tool's output.
    await expect(standard.locator('#output')).toHaveText('{"invocations":1}');
    expect(model.requests).toHaveLength(2);

    await composer.fill('Show the legacy fixture App.');
    await page.getByTestId('composer-send').click();
    await model.waitForRequests(4, 60_000);
    const legacyCard = preview('fixture_legacy');
    const legacy = legacyCard.frameLocator('iframe').frameLocator('iframe');
    // The first script consumes the injected output and private metadata immediately.
    await expect(legacy.locator('#result')).toContainText('"invocations":4');
    await expect(legacy.locator('#result')).toContainText('private-sentinel');
    await legacy.getByRole('button', { name: 'Save state' }).click();
    await expect(legacy.locator('#state')).toHaveText('{"page":1}');
    await page.reload();
    await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
    await expect(legacy.locator('#state')).toHaveText('{"page":1}');
    await expect(legacy.locator('#result')).toContainText('"invocations":4');
    await expect(legacyCard.getByText('Read-only MCP App', { exact: true })).toBeVisible();
    await expect(standardCard.getByText('Read-only MCP App', { exact: true })).toBeVisible();
    expect(model.requests).toHaveLength(4);

    await composer.fill('Show the exported Po session widget.');
    await page.getByTestId('composer-send').click();
    await model.waitForRequests(6, 60_000);
    const widget = preview('fixture_po_widget').frameLocator('iframe').frameLocator('iframe');
    await expect(widget.getByRole('heading', { name: 'Po session' })).toBeVisible();
    await expect(widget.getByText('exported-session', { exact: true })).toBeVisible();
    await expect(widget.getByText('fixture repository', { exact: true })).toBeVisible();
    await expect(widget.getByText('Default', { exact: true })).toBeVisible();

    await standardCard.getByRole('button', { name: 'Enable interactions' }).click();
    await expect(page.getByText('Enable fixture App interactions?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    await expect(standardCard.getByText('Interactions enabled. Tool calls still ask.', { exact: true })).toBeVisible();
    await standard.getByRole('button', { name: 'Call data' }).click();
    await expect(page.getByText('Allow fixture App to call app_data?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    // 1 standard + 2 callbacks + 1 legacy + 1 exported widget, no replay calls.
    await expect(standard.locator('#result')).toContainText('"invocations":6');
    await standard.getByRole('button', { name: 'Follow up' }).click();
    await expect(page.getByText('Send a follow-up from fixture?', { exact: true })).toBeVisible();
    await page.getByTestId('dialog-confirm').click();
    await model.waitForRequests(7, 60_000);
    await page.getByTestId('timeline-jump').click();
    await expect(page.getByText('Approved follow-up completed.', { exact: true })).toBeVisible();
    expect(
      model.requests[6]?.messages.some(
        (message) =>
          message.role === 'user' &&
          JSON.stringify(message.content).includes(
            '[MCP App fixture/standard, invocation fixture-standard]\\nContinue from the approved fixture App.',
          ),
      ),
    ).toBe(true);
    for (const request of model.requests) {
      expect(request.toolNames).not.toContain('fixture_app_data');
      expect(JSON.stringify(request.messages)).not.toContain('private-sentinel');
      expect(JSON.stringify(request.messages)).not.toContain('data-sentinel');
    }
  } catch (error) {
    const stdout = error instanceof Error && 'stdout' in error ? String(error.stdout) : '';
    const diagnosticFile = testInfo.outputPath('conversation-app-diagnostics.txt');
    fs.writeFileSync(
      diagnosticFile,
      `${String(error)}\nCLI stdout: ${stdout}\nServer: ${diagnostics}\nBrowser: ${browserErrors.join('\n')}\nUI: ${await page
        .locator('body')
        .innerText()
        .catch(() => 'unavailable')}\nTools: ${await page
        .getByTestId('entry-tool')
        .evaluateAll((nodes) => nodes.map((node) => node.outerHTML).join('\n'))
        .catch(() => 'unavailable')}`,
    );
    await testInfo.attach('conversation-app-diagnostics', { path: diagnosticFile, contentType: 'text/plain' });
    await page
      .screenshot({ path: testInfo.outputPath('conversation-app-failure.png'), fullPage: true })
      .catch((cause: unknown) => testInfo.attach('Screenshot failure', { body: String(cause) }));
    throw error;
  } finally {
    await page.close();
    for (const child of [web, server]) {
      if (!child || child.exitCode !== null) continue;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(kill);
    }
    await model.close();
    const history = path.join(agent, 'server', 'sessions');
    if (fs.existsSync(history)) fs.cpSync(history, testInfo.outputPath('session-debug'), { recursive: true });
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
