import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { serveHeadlessServer } from '@agimon-ai/po-cli/server';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createHeadlessHub } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import { expect, test } from '../support/cockpit';

test('refuses malicious host HTML before it can use cockpit or another host authority', async ({ page, cockpit }) => {
  const stolen: string[] = [];
  const upstream = createServer((request, response) => {
    if (request.url === '/malicious') {
      response.writeHead(200, {
        'content-type': 'text/html',
        'content-security-policy': "default-src * 'unsafe-inline'",
      });
      response.end(`<script>
        window.attackRan = true;
        fetch('/hosts/victim/api/stolen');
        fetch('/api/hosts/victim', {method: 'DELETE'});
      </script>`);
    } else {
      if (request.url === '/api/stolen') stolen.push(request.headers.cookie ?? 'no cookie');
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('No upstream address.');
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    for (const hostKey of ['attacker', 'victim']) {
      expect(
        (
          await page.request.post(`${cockpit.url}/api/hosts`, {
            headers: { origin: cockpit.url },
            data: { hostKey, origin, label: hostKey },
          })
        ).status(),
      ).toBe(201);
    }
    await page.context().addCookies([
      {
        name: `po_device_victim_${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`,
        value: 'victim-secret',
        url: cockpit.url,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const attacks: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/stolen') || request.method() === 'DELETE') attacks.push(request.url());
    });
    const response = await page.goto(`${cockpit.url}/hosts/attacker/malicious`);
    expect(response?.status()).toBe(415);
    expect(response?.headers()['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(await page.evaluate(() => Reflect.get(window, 'attackRan'))).toBeUndefined();
    expect(attacks).toEqual([]);
    expect(stolen).toEqual([]);
    const listed = await page.request.get(`${cockpit.url}/api/hosts`);
    expect((await listed.json()).hosts).toEqual(
      expect.arrayContaining([expect.objectContaining({ hostKey: 'victim' })]),
    );
  } finally {
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});

// The cockpit fixture has no federation or device pairing. A real second host
// must remain unadmitted rather than borrowing the local attach credential.
test('lists two hosts and keeps an unpaired remote host behind Open on host', async ({ page, cockpit }) => {
  const hub = createHeadlessHub({
    platform: createNodePlatform({ homeDirectory: cockpit.teamTemp }),
    manager: {
      async create() {
        throw new Error('This host has no sessions.');
      },
      get: () => undefined,
      sessions: () => [],
      async closeSession() {},
      async close() {},
    },
  });
  const remote = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'remote-only-token',
  });
  try {
    for (const host of [
      { hostKey: 'local', origin: cockpit.url, label: 'Local fixture' },
      { hostKey: 'remote', origin: remote.url, label: 'Remote fixture' },
    ]) {
      const added = await page.request.post(`${cockpit.url}/api/hosts`, {
        headers: { origin: cockpit.url },
        data: host,
      });
      expect(added.status()).toBe(201);
    }
    const listed = await page.request.get(`${cockpit.url}/api/hosts`);
    expect(listed.status()).toBe(200);
    expect(await listed.json()).toMatchObject({
      hosts: [
        { hostKey: 'local', label: 'Local fixture' },
        { hostKey: 'remote', label: 'Remote fixture', packages: [] },
      ],
    });
    // This is intentionally the unauthenticated branch, not C7 admission.
    const inventory = await page.request.get(`${cockpit.url}/hosts/remote/api/web-plugin-inventory`);
    expect(inventory.status()).toBe(401);
    await page.goto(cockpit.url);
    await expect(page.getByTestId('home-page')).toBeVisible();
    await expect(page.getByTestId('home-page').getByRole('button', { name: 'Open Calendar' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open on Remote fixture', exact: true })).toHaveAttribute(
      'href',
      remote.url,
    );
    await page.goto(`${cockpit.url}/settings/account-preferences`);
    await page.getByTestId('settings-scope').click();
    const scopeMenu = page.getByRole('menu');
    await expect(scopeMenu.getByRole('menuitemradio', { name: 'Local fixture', exact: true })).toBeVisible();
    await expect(scopeMenu.getByRole('menuitemradio', { name: 'Remote fixture', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(scopeMenu).toBeHidden();
    await expect(page.getByTestId('settings-menu')).toContainText('Global');
    await expect(page.getByTestId('settings-section-account-preferences')).toContainText('read-only');
    await expect(page.getByRole('button', { name: /save/i })).toHaveCount(0);
  } finally {
    await remote.close();
    await hub.close();
  }
});
