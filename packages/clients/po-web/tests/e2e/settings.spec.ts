import fs from 'node:fs';
import path from 'node:path';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { createHostHandshake, type SealedChannel } from '@agimon-ai/po-web-security/node';
import type { Page } from '@playwright/test';

import { expect, test } from '../support/cockpit';

// The hub composes Pi's provider catalog on the first providers request;
// that first read is the slow one.
const FIRST_READ_MS = 30_000;

type StoredAuth = Record<string, { type: string; key?: string }>;

function authPath(agentDir: string): string {
  return path.join(agentDir, 'auth.json');
}

function readAuth(agentDir: string): StoredAuth {
  return JSON.parse(fs.readFileSync(authPath(agentDir), 'utf8')) as StoredAuth;
}

/** Session MCP opens from the session's rail menu. */
async function openSessionMcp(page: import('@playwright/test').Page, sessionUrl: string): Promise<void> {
  const sessionId = decodeURIComponent(new URL(sessionUrl).pathname.split('/session/')[1] ?? '');
  await page.getByTestId(`session-menu-${sessionId}`).click();
  await page.getByTestId(`session-mcp-open-${sessionId}`).click();
}

/** The AI settings page opens on Models; provider rows and sign-in actions live on the Providers tab. */
async function openProvidersTab(page: import('@playwright/test').Page): Promise<void> {
  await page.getByTestId('provider-tab-connections').click({ timeout: FIRST_READ_MS });
}

test('opens the settings pages from the rail and lists providers', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('settings-open').click();
  await expect(page).toHaveURL(/\/settings\/providers\?workspace=[^&]+$/);
  await expect(page.getByTestId('settings-section-providers')).toHaveAttribute('data-active', 'true');
  await openProvidersTab(page);

  const anthropic = page.getByTestId('provider-anthropic');
  await expect(anthropic).toHaveAttribute('data-authenticated', 'false', { timeout: FIRST_READ_MS });
  await expect(page.getByTestId('provider-status-anthropic')).toHaveText(/not connected/i);
  await expect(anthropic.getByTestId('provider-login-api_key-anthropic')).toBeVisible();
  await expect(anthropic.getByTestId('provider-login-oauth-anthropic')).toBeVisible();
  await expect(anthropic.getByTestId('provider-logout-anthropic')).toHaveCount(0);

  await page.getByTestId('settings-close').click();
  await expect(page.getByTestId('cockpit')).toBeVisible();
  await expect(page).toHaveURL(/\/session\/s1$/);
});

test('saves a named tunnel on the remote control settings page and reuses it after reload', async ({
  page,
  cockpit,
}) => {
  let tunnel: Record<string, unknown> = { kind: 'quick' };
  const settings = () => ({
    autoCloseEnabled: false,
    autoCloseMinutes: 60,
    sessionExpiryEnabled: false,
    idleMinutes: 30,
    absoluteHours: 12,
    tunnel,
  });
  await page.route('**/api/remote', async (route) => {
    await route.fulfill({ json: { state: { status: 'off', devices: [], pending: [], settings: settings() } } });
  });
  await page.route('**/api/remote/settings', async (route) => {
    const patch = route.request().postDataJSON() as { tunnel?: Record<string, unknown> };
    if (patch.tunnel !== undefined) tunnel = patch.tunnel;
    await route.fulfill({ json: { settings: settings() } });
  });

  await page.goto(`${cockpit.url}/settings/remote`);
  await expect(page.getByTestId('settings-section-remote')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('remote-tunnel-quick')).toHaveAttribute('data-state', 'checked');

  await page.getByTestId('remote-tunnel-named').click();
  await page.getByTestId('remote-tunnel-hostname').fill('https://po.example.com');
  await expect(page.getByTestId('remote-tunnel-save')).toBeDisabled();
  await expect(page.getByTestId('remote-tunnel-settings')).toContainText('without https://');

  await page.getByTestId('remote-tunnel-hostname').fill('po.example.com');
  await page.getByTestId('remote-tunnel-token-file').fill('/Users/me/.cloudflared/po.token');
  await page.getByText('Tunnel you manage with cloudflared').click();
  await page.getByTestId('remote-tunnel-name').fill('po');
  const saved = page.waitForResponse('**/api/remote/settings');
  await page.getByTestId('remote-tunnel-save').click();
  await saved;
  await expect(page.getByTestId('remote-tunnel-save')).toBeDisabled();

  await page.reload();
  await expect(page.getByTestId('remote-tunnel-named')).toHaveAttribute('data-state', 'checked');
  await expect(page.getByTestId('remote-tunnel-hostname')).toHaveValue('po.example.com');
  await expect(page.getByTestId('remote-tunnel-token-file')).toHaveValue('/Users/me/.cloudflared/po.token');
  await page.getByText('Tunnel you manage with cloudflared').click();
  await expect(page.getByTestId('remote-tunnel-name')).toHaveValue('po');
});

test('creates and revokes signed URL and OAuth session MCP clients', async ({ page, cockpit }) => {
  const config = {
    mcpUrl: 'https://po.example.com/api/workspaces/workspace/sessions/s1/mcp',
    mcpAppUrl: 'https://po.example.com/api/workspaces/workspace/sessions/s1/mcp-app',
    audience: 'https://po.example.com/api/workspaces/workspace/sessions/s1/mcp',
    authorizationEndpoint: 'https://po.example.com/oauth/authorize',
    tokenEndpoint: 'https://po.example.com/oauth/token',
    tools: [{ name: 'bash', label: 'Bash', description: 'Run a shell command.' }],
    skills: [{ name: 'review', description: 'Review the current changes.', uri: 'po://skills/review' }],
  };
  let clients: Record<string, unknown>[] = [];
  // Session MCP URLs hang off Remote Control's public origin; the page asks for the config only
  // once Remote Control reports one.
  await page.route('**/api/remote', (route) =>
    route.fulfill({
      json: {
        state: {
          status: 'on',
          publicUrl: 'https://po.example.com',
          devices: [],
          pending: [],
          settings: {
            autoCloseEnabled: false,
            autoCloseMinutes: 60,
            sessionExpiryEnabled: false,
            idleMinutes: 30,
            absoluteHours: 12,
            tunnel: { kind: 'quick' },
          },
        },
      },
    }),
  );
  await page.route('**/api/workspaces/*/sessions/*/mcp/config', (route) => route.fulfill({ json: config }));
  await page.route('**/api/workspaces/*/sessions/*/mcp/clients', async (route) => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as {
        redirectUri?: string;
        authMethod?: 'api_key' | 'url_token';
        scope: string;
        routing: 'conversation' | 'single_session';
      };
      const metadata = {
        ...input,
        redirectUri: input.redirectUri ?? '',
        name: 'ChatGPT · po.example.com',
        clientId: 'chatgpt-client',
        tokenEndpointAuthMethod:
          input.authMethod === 'url_token'
            ? 'url_token'
            : input.authMethod === 'api_key'
              ? 'api_key'
              : 'client_secret_post',
        createdAt: Date.now(),
        tools: [],
        skills: [],
        audience: config.audience,
      };
      clients = [metadata];
      const credential =
        input.authMethod === 'url_token'
          ? {
              connectionUrl: `${config.mcpUrl}/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature`,
              mcpAppConnectionUrl: `${config.mcpAppUrl}/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature`,
            }
          : { clientSecret: 'one-time-secret' };
      await route.fulfill({ status: 201, json: { client: { ...metadata, ...credential } } });
      return;
    }
    await route.fulfill({ json: { clients } });
  });
  await page.route('**/api/workspaces/*/sessions/*/mcp/clients/*', async (route) => {
    clients = [];
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  // Session MCP lives in the session menu, scoped to that session.
  await openSessionMcp(page, cockpit.sessionUrl);
  await expect(page.getByTestId('session-mcp-dialog')).toBeVisible();
  await page.getByTestId('session-mcp-direct-endpoints').locator('summary').click();
  await expect(page.getByTestId('session-mcp-url')).toHaveText(config.mcpUrl);
  await expect(page.getByTestId('session-mcp-app-url')).toHaveText(config.mcpAppUrl);
  await expect(page.getByTestId('session-mcp-file-transfer')).toHaveCount(0);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  for (const [testId, url] of [
    ['session-mcp-url', config.mcpUrl],
    ['session-mcp-app-url', config.mcpAppUrl],
  ]) {
    await page.getByTestId(`${testId}-copy`).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  }
  await expect(page.getByTestId('session-mcp-routing')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#session-mcp-routing-description')).toContainText('All tool calls run in this Po session');
  await expect(page.getByTestId('session-mcp-create-button')).toBeEnabled();
  const keyRequest = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/mcp/clients'),
  );
  await page.getByTestId('session-mcp-create-button').click();
  expect((await keyRequest).postDataJSON()).toEqual({
    authMethod: 'url_token',
    scope: 'session',
    routing: 'single_session',
  });
  await expect(page.getByTestId('session-mcp-created-url')).toContainText('/mcp/eyJ');
  await expect(page.getByTestId('session-mcp-created-app-url')).toContainText('/mcp-app/eyJ');
  for (const testId of ['session-mcp-created-url', 'session-mcp-created-app-url']) {
    const url = await page.getByTestId(testId).textContent();
    await page.getByTestId(`${testId}-copy`).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  }
  await expect(page.getByTestId('session-mcp-secret')).toContainText('no additional authentication');
  await page.getByTestId('session-mcp-client-menu-chatgpt-client').click();
  await page.getByRole('menuitem', { name: 'Revoke' }).click();
  await expect(page.getByTestId('session-mcp-revoke-confirm-chatgpt-client')).toBeVisible();
  await page.getByTestId('session-mcp-revoke-confirm-btn-chatgpt-client').click();
  await expect(page.getByTestId('session-mcp-secret')).toHaveCount(0);
  await page.getByTestId('session-mcp-auth-method').click();
  await page.getByRole('option', { name: 'OAuth (callback required)' }).click();
  await expect(page.getByTestId('session-mcp-create-button')).toBeDisabled();
  await page.getByTestId('session-mcp-routing').click();
  await expect(page.getByTestId('session-mcp-routing')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#session-mcp-routing-description')).toContainText(
    'runs each conversation in its own Po session',
  );
  await expect(page.getByTestId('session-mcp-name')).toHaveCount(0);
  await expect(page.getByTestId('session-mcp-tools')).toHaveCount(0);
  await expect(page.getByTestId('session-mcp-skills')).toHaveCount(0);

  await page.getByTestId('session-mcp-callback').fill('http://chatgpt.com/callback');
  await expect(page.getByTestId('session-mcp-create-button')).toBeDisabled();
  await page.getByTestId('session-mcp-callback').fill('https://chatgpt.com/callback');

  const createdRequest = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/mcp/clients'),
  );
  await page.getByTestId('session-mcp-create-button').click();
  expect((await createdRequest).postDataJSON()).toEqual({
    redirectUri: 'https://chatgpt.com/callback',
    scope: 'session',
    routing: 'conversation',
  });
  await page.setViewportSize({ width: 800, height: 520 });
  await expect(page.getByTestId('session-mcp-created-id')).toHaveText('chatgpt-client');
  await page.getByTestId('session-mcp-created-secret-copy').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('one-time-secret');
  await expect(page.getByTestId('session-mcp-secret')).toContainText('client_secret_post');

  // Closing the dialog discards the one-time secret; the client stays listed.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-mcp-dialog')).toHaveCount(0);
  await openSessionMcp(page, cockpit.sessionUrl);
  await expect(page.getByTestId('session-mcp-secret')).toHaveCount(0);
  await expect(page.getByTestId('session-mcp-clients')).toContainText('ChatGPT · po.example.com');
  await page.getByTestId('session-mcp-client-menu-chatgpt-client').click();
  await page.getByRole('menuitem', { name: 'Revoke' }).click();
  await expect(page.getByTestId('session-mcp-revoke-confirm-chatgpt-client')).toBeVisible();
  await page.getByTestId('session-mcp-revoke-confirm-btn-chatgpt-client').click();
  await expect(page.getByTestId('session-mcp-clients')).toContainText('No clients yet');
});

/** Browser startup over real sealed channels on the loopback cockpit so the trusted service worker can verify plugin compositions. */
async function remoteStartup(
  page: Page,
  localUrl: string,
  respond?: (request: { method: string; target: string }) =>
    | {
        status: number;
        body: Buffer;
        headers?: [string, string][];
      }
    | undefined,
) {
  const origin = new URL(localUrl).origin;
  const wsOrigin = origin.replace(/^http/, 'ws');
  const host = createHostHandshake(NodeWebSecurityCryptoLive);
  const channels = new Map<string, SealedChannel>();
  const registrations: string[] = [];
  const plaintextRequests: string[] = [];
  const sealedTargets: string[] = [];
  await page.addInitScript((publicKey) => {
    sessionStorage.setItem('po.channelKey', publicKey);
  }, host.publicKey);
  await page.context().addCookies([{ name: 'paired-device', value: 'fixture', url: origin }]);
  await page.routeWebSocket(`${wsOrigin}/**`, async (socket) => {
    const channel = channels.get('protocol');
    const url = new URL(socket.url());
    if (url.pathname !== '/api/ws' || channel === undefined) {
      await socket.close();
      return;
    }
    const upstream = socket.connectToServer();
    socket.onMessage((raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const opened = channel.open(JSON.parse(text));
      if (!opened.ok) throw new Error(`The gateway could not open a protocol frame: ${opened.failure}`);
      upstream.send(Buffer.from(opened.plaintext).toString('utf8'));
    });
    upstream.onMessage((raw) => {
      const bytes = typeof raw === 'string' ? Buffer.from(raw) : raw;
      const sealed = channel.seal(bytes);
      if (!sealed.ok) throw new Error(`The gateway could not seal a protocol frame: ${sealed.failure}`);
      socket.send(JSON.stringify(sealed.envelope));
    });
  });
  await page.route(`${origin}/api/**`, async (route) => {
    const url = new URL(route.request().url());
    plaintextRequests.push(url.pathname);
    await route.fulfill({ status: 401, json: { error: 'Remote HTTP requests must use the sealed gateway.' } });
  });
  await page.route(`${origin}/api/remote/channel`, async (route) => {
    const registration = route.request().postDataJSON() as { scope: string; clientPublicKey: string };
    registrations.push(registration.scope);
    const channel = host.accept(registration.clientPublicKey);
    if (channel === undefined) throw new Error('The host refused a valid fixture client key.');
    channels.set(registration.scope, channel);
    await route.fulfill({ json: { ok: true } });
  });
  await page.route(`${origin}/api/remote/request`, async (route) => {
    const channel = channels.get('http');
    if (channel === undefined) throw new Error('HTTP requested before its channel registration.');
    const opened = channel.open(route.request().postDataJSON());
    if (!opened.ok) throw new Error(`The gateway could not open the request: ${opened.failure}`);
    const request = JSON.parse(Buffer.from(opened.plaintext).toString()) as { method: string; target: string };
    sealedTargets.push(request.target);
    const response =
      respond?.(request) ??
      (await (async () => {
        const upstream = await route.fetch({ url: `${localUrl}${request.target}`, method: request.method });
        const contentType = upstream.headers()['content-type'];
        return {
          status: upstream.status(),
          headers: contentType === undefined ? [] : ([['content-type', contentType]] as [string, string][]),
          body: await upstream.body(),
        };
      })());
    const sealed = channel.seal(
      Buffer.from(
        JSON.stringify({
          v: 1,
          status: response.status,
          headers: response.headers ?? [['content-type', 'application/json']],
          body: response.body.toString('base64'),
        }),
      ),
    );
    if (!sealed.ok) throw new Error(`The gateway could not seal the response: ${sealed.failure}`);
    await route.fulfill({ json: sealed.envelope });
  });
  return { registrations, plaintextRequests, sealedTargets };
}

test('hides session MCP creation from a remote caller while retaining permitted metadata', async ({
  page,
  cockpit,
}) => {
  const startup = await remoteStartup(page, cockpit.url, (request) => {
    const pathname = new URL(request.target, cockpit.url).pathname;
    if (/^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/mcp\/config$/.test(pathname)) {
      return {
        status: 200,
        body: Buffer.from(
          JSON.stringify({
            mcpUrl: 'https://po.example.com/session/mcp',
            mcpAppUrl: 'https://po.example.com/session/mcp-app',
            audience: 'https://po.example.com/session/mcp',
            authorizationEndpoint: 'https://po.example.com/oauth/authorize',
            tokenEndpoint: 'https://po.example.com/oauth/token',
            tools: [],
            skills: [],
          }),
        ),
      };
    }
    if (/^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/mcp\/clients$/.test(pathname)) {
      return {
        status: 200,
        body: Buffer.from(
          JSON.stringify({
            clients: [
              {
                clientId: 'existing',
                name: 'Existing ChatGPT',
                redirectUri: 'https://chatgpt.com/callback',
                tokenEndpointAuthMethod: 'client_secret_post',
                createdAt: 1,
                scope: 'session',
                tools: [],
                skills: [],
                audience: 'https://po.example.com/session/mcp',
              },
            ],
          }),
        ),
      };
    }
    return undefined;
  });

  await page.goto(cockpit.sessionUrl);
  await expect.poll(() => startup.registrations).toEqual(['session', 'protocol', 'http']);
  await openSessionMcp(page, cockpit.sessionUrl);
  await expect(page.getByTestId('session-mcp-remote-note')).toBeVisible();
  await expect(page.getByTestId('session-mcp-create')).toHaveCount(0);
  await expect(page.getByTestId('session-mcp-clients')).toContainText('Existing ChatGPT');
  await page.getByTestId('session-mcp-client-menu-existing').click();
  await expect(page.getByRole('menuitem', { name: 'Revoke' })).toBeVisible();
  expect(startup.plaintextRequests).toEqual([]);
});

test('shows a provider as authenticated from auth.json and signs it out', async ({ page, cockpit }) => {
  fs.writeFileSync(authPath(cockpit.agentDir), JSON.stringify({ anthropic: { type: 'api_key', key: 'sk-ant-test' } }));

  await page.goto(`${cockpit.url}/settings/providers`);
  await openProvidersTab(page);
  const anthropic = page.getByTestId('provider-anthropic');
  await expect(anthropic).toHaveAttribute('data-authenticated', 'true', { timeout: FIRST_READ_MS });
  await expect(page.getByTestId('provider-status-anthropic')).toHaveText('Connected');
  await expect(anthropic).toContainText(/Signed in with an API key, saved on this machine/);

  await page.getByTestId('provider-actions-anthropic').click();
  await page.getByTestId('provider-logout-anthropic').click();
  await page.getByTestId('provider-logout-confirm-anthropic').click();
  await expect(anthropic).toHaveAttribute('data-authenticated', 'false');
  await expect(page.getByTestId('provider-status-anthropic')).toHaveText(/not connected/i);
  expect(readAuth(cockpit.agentDir).anthropic).toBeUndefined();
});

test('signs in with an API key through the login flow', async ({ page, cockpit }) => {
  await page.goto(`${cockpit.url}/settings/providers`);
  await openProvidersTab(page);
  await page.getByTestId('provider-login-api_key-anthropic').click({ timeout: FIRST_READ_MS });

  const dialog = page.getByTestId('login-flow');
  await expect(dialog).toHaveAttribute('data-status', 'running');
  await expect(page.getByTestId('login-prompt')).toHaveAttribute('data-prompt-type', 'secret');
  await expect(page.getByTestId('login-prompt')).toContainText(/api key/i);
  await page.getByTestId('login-prompt-input').fill('sk-ant-e2e');
  await page.getByTestId('login-prompt-submit').click();

  await expect(dialog).toHaveAttribute('data-status', 'succeeded');
  await expect(page.getByTestId('login-flow-outcome')).toHaveText(/signed in to Anthropic/);
  await page.getByTestId('login-flow-close').click();
  await expect(dialog).toHaveCount(0);

  await expect(page.getByTestId('provider-anthropic')).toHaveAttribute('data-authenticated', 'true');
  await expect(page.getByTestId('provider-status-anthropic')).toHaveText('Connected');
  await expect(page.getByTestId('provider-anthropic')).toContainText(
    /Signed in with an API key, saved on this machine/,
  );
  expect(readAuth(cockpit.agentDir).anthropic).toEqual({ type: 'api_key', key: 'sk-ant-e2e' });
});

test('cancels a login flow and stays signed out', async ({ page, cockpit }) => {
  await page.goto(`${cockpit.url}/settings/providers`);
  await openProvidersTab(page);
  await page.getByTestId('provider-login-api_key-anthropic').click({ timeout: FIRST_READ_MS });

  const dialog = page.getByTestId('login-flow');
  await expect(page.getByTestId('login-prompt-input')).toBeVisible();
  await page.getByTestId('login-flow-cancel').click();
  await expect(dialog).toHaveAttribute('data-status', 'cancelled');
  await expect(page.getByTestId('login-flow-outcome')).toHaveText(/cancelled/);
  await page.getByTestId('login-flow-close').click();

  await expect(page.getByTestId('provider-anthropic')).toHaveAttribute('data-authenticated', 'false');
  expect(fs.existsSync(authPath(cockpit.agentDir)) ? readAuth(cockpit.agentDir).anthropic : undefined).toBeUndefined();
});

test('requests browser notification permission from the settings button', async ({ page, cockpit }) => {
  await page.addInitScript(() => {
    class NotificationStub {
      static permission = 'default';
      static requestPermission(): Promise<'granted'> {
        (window as typeof window & { notificationPermissionRequested?: boolean }).notificationPermissionRequested =
          true;
        NotificationStub.permission = 'granted';
        return Promise.resolve('granted');
      }
    }
    Object.defineProperty(window, 'Notification', { configurable: true, value: NotificationStub });
  });

  await page.goto(`${cockpit.url}/settings/notifications`);
  await expect(page.getByTestId('settings-section-notifications')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('notification-permission-status')).toContainText("hasn't been asked yet");
  await page.getByTestId('browser-notification-request').click();
  await expect(page.getByTestId('notification-permission-status')).toContainText('Allowed in this browser');
  expect(
    await page.evaluate(
      () => (window as typeof window & { notificationPermissionRequested?: boolean }).notificationPermissionRequested,
    ),
  ).toBe(true);
});

test('requests open-page notification permission without Web Push', async ({ page, cockpit }) => {
  await page.addInitScript(() => {
    class NotificationStub {
      static permission = 'default';
      static requestPermission(): Promise<'granted'> {
        NotificationStub.permission = 'granted';
        return Promise.resolve('granted');
      }
    }
    Object.defineProperty(window, 'Notification', { configurable: true, value: NotificationStub });
    Reflect.deleteProperty(window, 'PushManager');
  });

  await page.goto(`${cockpit.url}/settings/notifications`);
  await page.getByTestId('browser-notification-request').click();
  await expect(page.getByTestId('notification-permission-status')).toContainText('Allowed in this browser');
  await expect(page.getByTestId('browser-notification-request')).toHaveCount(0);
});

test('lists the presets and makes another one the default', async ({ page, cockpit }) => {
  let view = {
    defaultPreset: 'copilot',
    presets: [
      { name: 'copilot', description: 'Coding.', layers: [{ name: 'team', packages: ['po-team'] }] },
      { name: 'minimal', description: 'Lean.', layers: [] },
    ],
    alwaysIncluded: ['po-help'],
    hash: 'modes-v1',
  };
  let sentHash: string | undefined;
  await page.route('**/api/settings/presets', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { defaultPreset: string; expectedHash: string };
      sentHash = body.expectedHash;
      view = { ...view, defaultPreset: body.defaultPreset, hash: 'modes-v2' };
    }
    await route.fulfill({ json: view });
  });

  await page.goto(`${cockpit.url}/settings/presets`);
  // Old /settings/presets links land on Extensions, which holds Presets.
  await expect(page).toHaveURL(/\/settings\/extensions$/);
  await expect(page.getByTestId('settings-section-extensions')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('preset-copilot')).toContainText('Default');
  await expect(page.getByTestId('preset-layers')).toContainText('po-team');

  await page.getByTestId('preset-actions-minimal').click();
  await page.getByTestId('preset-make-default-minimal').click();
  await expect.poll(() => view.defaultPreset).toBe('minimal');
  expect(sentHash).toBe('modes-v1');
  await expect(page.getByTestId('preset-minimal')).toContainText('Default');
});

test('reads and writes the image limits on the images page', async ({ page, cockpit }) => {
  let images = { autoResize: true, maxDimension: 2000, minDimension: 256, maxAllowedDimension: 2000 };
  await page.route('**/api/settings/images', async (route) => {
    if (route.request().method() === 'PUT') {
      const patch = route.request().postDataJSON() as { autoResize?: boolean; maxDimension?: number };
      images = { ...images, ...patch };
    }
    await route.fulfill({ json: images });
  });

  await page.goto(`${cockpit.url}/settings/images`);
  await expect(page.getByTestId('settings-section-images')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('image-max-dimension')).toHaveValue('2000');

  // A typed cap saves on its own button, so the field is dirty until then.
  await page.getByTestId('image-max-dimension').fill('1024');
  const saveRequest = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().endsWith('/api/settings/images'),
  );
  await page.getByTestId('image-max-dimension-save').click();
  expect((await saveRequest).postDataJSON()).toEqual({ maxDimension: 1024 });
  await expect(page.getByTestId('image-max-dimension-save')).toBeDisabled();

  // The toggle applies at once, and turning it off locks the cap with it.
  await page.getByTestId('image-auto-resize').click();
  await expect.poll(() => images.autoResize).toBe(false);
  await expect(page.getByTestId('image-max-dimension')).toBeDisabled();
});
test.describe('with the synced bundle', () => {
  test.use({ assets: 'synced' });

  test('keeps a contributed settings deep link while its composition loads', async ({ page, cockpit }) => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/compositions', async (route) => {
      await ready;
      await route.continue();
    });
    // Let the real shell verification finish before intercepting template discovery.
    await page.route('**/api/compositions', (route) => route.continue(), { times: 1 });
    try {
      await page.goto(`${cockpit.url}/settings/planning`);
      // The server picks the web template from /api/compositions and the template draws Settings,
      // so no settings shell can exist before that response; the host holds the deep link instead.
      await expect(page.getByTestId('template-loading')).toBeVisible();
      await expect(page.getByTestId('settings')).toHaveCount(0);
      await expect(page.getByTestId('template-diagnostic')).toBeHidden();
      await expect(page).toHaveURL(/\/settings\/planning$/);
    } finally {
      release();
    }
    await expect(page.getByTestId('settings-model-main.model')).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('settings-model-main.model')).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/planning$/);
  });
});

// The metrics page is contributed by po-log, so it exists only in the
// synced-style composition the Playwright global setup builds from every
// workspace plugin.
test.describe('with the synced bundle, which carries the po-log metrics page', () => {
  test.use({ assets: 'synced' });

  test('opens the metrics page and settles on a state it can name', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();

    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-section-metrics').click();
    await expect(page).toHaveURL(/\/settings\/metrics\?workspace=[^&]+$/);

    // The page is drawn by the package rather than rendered from declared
    // fields, so reaching it exercises the whole settings-panel contribution.
    await expect(page.getByTestId('settings-panel-metrics')).toBeVisible();
    await expect(page.getByTestId('metrics-panel')).toBeVisible();

    // Whether a log sink runs is a property of the machine, not of the
    // cockpit, so this asserts the page reaches a state it can explain rather
    // than pinning one of them. An unexplained error is the actual failure.
    await expect(page.getByTestId('metrics-empty').or(page.getByTestId('metrics-group-bars'))).toBeVisible({
      timeout: FIRST_READ_MS,
    });
    await expect(page.getByTestId('metrics-error')).toHaveCount(0);
  });
});
