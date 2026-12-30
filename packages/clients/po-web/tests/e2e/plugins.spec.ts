import { readFileSync } from 'node:fs';

import { expect, test } from '../support/cockpit';

// Chromium launch options are worker-scoped. The 3D workspace needs WebGL2.
test.use({ launchOptions: { args: ['--enable-unsafe-swiftshader'] } });

const IMAGE_MAKER = {
  id: 'image-gen',
  name: 'Image maker',
  description: 'Makes pictures from a sentence.',
  category: 'Create',
  icon: 'image',
  publisher: 'Po',
  tier: 'plugin',
  packages: ['@agimon-ai/po-image-gen'],
  installable: true,
  version: '1.2.0',
};

test('installs a plugin from the catalog into the default preset and opens its page', async ({ page, cockpit }) => {
  // Includes full cockpit startup, the host install poll, onboarding and two trips into detail.
  test.slow();
  let installed = false;
  let presets = {
    defaultPreset: 'everyday',
    presets: [{ name: 'everyday', description: 'Everyday.', layers: [] as { name: string; packages: string[] }[] }],
    alwaysIncluded: [],
    hash: 'modes-v1',
    defaultHash: 'modes-v1',
  };
  let sent: unknown;
  await page.route('**/api/plugins/marketplace/catalog', (route) =>
    route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, installed }] } }),
  );
  // Host and workspace preset reads alike: Plugins opens on this computer unless scope=workspace is given.
  await page.route(
    (url) => url.pathname.endsWith('/settings/presets'),
    (route) => route.fulfill({ json: presets }),
  );
  await page.route('**/api/plugins/plugin-settings/view', (route) => route.fulfill({ status: 404, json: {} }));
  await page.route('**/api/plugins/marketplace/installs', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      json: { id: 'op1', layer: 'image-gen', state: 'installing', membershipCommitted: false },
    });
  });
  await page.route('**/api/plugins/marketplace/installs/op1', async (route) => {
    // The host commits membership itself; the browser only reads the result and the new presets.
    installed = true;
    presets = {
      ...presets,
      presets: [{ ...presets.presets[0]!, layers: [{ name: 'image-gen', packages: IMAGE_MAKER.packages }] }],
      hash: 'modes-v2',
      defaultHash: 'modes-v2',
    };
    await route.fulfill({ json: { id: 'op1', layer: 'image-gen', state: 'succeeded', membershipCommitted: true } });
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('plugins-open').click();
  await expect(page).toHaveURL(/\/plugins/);
  // The page sits inset from the frame like Settings does, not flush against its edges.
  const heading = page.getByRole('heading', { name: 'Plugins', exact: true });
  const frame = page.getByTestId('plugin-page-plugins');
  const [headingBox, frameBox] = [await heading.boundingBox(), await frame.boundingBox()];
  expect(headingBox!.x - frameBox!.x).toBeGreaterThanOrEqual(16);
  expect(headingBox!.y - frameBox!.y).toBeGreaterThanOrEqual(12);
  await page.screenshot({ path: test.info().outputPath('plugins-padding.png') });

  // Default tab is Installed; switch to Discover to install an available plugin.
  await expect(page.getByRole('tab', { name: /Installed/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Discover' }).click();

  const card = frame.getByRole('button', { name: 'Image maker', exact: true });
  const featured = frame.getByRole('button', { name: 'View plugin', exact: true });
  await featured.click();
  await frame.getByRole('button', { name: 'Install', exact: true }).click();
  // Only the curated id goes over the wire: no package names, no layer definition.
  await expect
    .poll(() => sent)
    .toEqual({
      layer: 'image-gen',
      scope: 'host',
      name: 'everyday',
      expectedHash: 'modes-v1',
    });

  // Turning it on hands over to the plugin's own setup, inside the host's frame.
  const setup = page.getByRole('dialog', { name: 'Set up Image maker' });
  await expect(setup).toBeVisible({ timeout: 10_000 });
  await expect(setup).toContainText('OpenAI Codex sign-in');
  await expect(setup.getByRole('button', { name: 'Sign in with ChatGPT' })).toBeVisible();
  await setup.getByRole('button', { name: 'Later' }).click();
  await expect(setup).toBeHidden();
  // Installation keeps the plugin in Discover and adds it to Installed.
  await frame.getByRole('button', { name: 'Discover', exact: true }).click();
  await expect(featured).toBeVisible();
  await page.getByRole('tab', { name: /Installed/ }).click();
  await expect(card).toBeVisible();
  await frame.getByRole('button', { name: /needs? attention in Image maker/ }).click();
  await expect(page).toHaveURL(/#settings$/);
  await expect(page.getByRole('tab', { name: /^Settings/ })).toHaveAttribute('aria-selected', 'true');
  await frame.getByRole('button', { name: 'Installed', exact: true }).click();
  await card.click();
  await expect(page).toHaveURL(/\/plugins\/image-gen/);
  // This host predates catalog provenance. A matching package name alone must not load the image.
  await expect(page.getByRole('tab', { name: 'Information', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel').locator('figure')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Technical' }).click();
  await expect(page.getByRole('heading', { name: 'Presets', exact: true })).toBeVisible();
});

test('lists presets and creates a new one from Installed', async ({ page, cockpit }) => {
  let presets = {
    defaultPreset: 'everyday',
    presets: [
      {
        name: 'everyday',
        description: 'Everyday.',
        layers: [{ name: 'image-gen', packages: IMAGE_MAKER.packages }],
      },
    ],
    alwaysIncluded: [],
    hash: 'modes-v1',
    defaultHash: 'modes-v1',
  };
  let created: unknown;
  await page.route('**/api/plugins/marketplace/catalog', (route) =>
    route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, installed: true }] } }),
  );
  await page.route('**/api/plugins/plugin-settings/view', (route) => route.fulfill({ status: 404, json: {} }));
  await page.route(
    (url) => url.pathname.endsWith('/settings/presets'),
    (route) => route.fulfill({ json: presets }),
  );
  await page.route(
    (url) => url.pathname.endsWith('/settings/presets/create'),
    async (route) => {
      created = route.request().postDataJSON();
      presets = {
        ...presets,
        presets: [...presets.presets, { name: 'writing', description: '', layers: [] }],
        hash: 'modes-v2',
        defaultHash: 'modes-v2',
      };
      await route.fulfill({ json: presets });
    },
  );

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('plugins-open').click();
  await page.getByTestId('plugins-preset').click();
  await page.getByTestId('plugins-preset-edit').click();

  const list = page.getByRole('list', { name: 'Presets' });
  await expect(list).toContainText('everyday');
  await expect(list).toContainText('1 plugin');
  const actions = list.getByRole('button', { name: 'everyday actions' });
  await actions.click();
  await expect(page.getByRole('menuitem', { name: 'Open Image maker' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(actions).toBeFocused();

  await page.getByRole('button', { name: 'New preset' }).click();
  await page.getByLabel('Name').fill('writing');
  // The rail's Create menu shares the name, so stay inside the plugin page.
  await page.getByTestId('plugin-page-plugins').getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => created).toMatchObject({ name: 'writing', expectedHash: 'modes-v1' });
  await expect(list).toContainText('writing');
});

test.describe('installed local plugin', () => {
  test.use({ assets: 'synced' });

  test('opens the existing panel from Plugins and preserves host and repository Settings bookmarks', async ({
    page,
    cockpit,
  }) => {
    await page.route('**/api/plugins/marketplace/catalog', (route) => route.fulfill({ json: { layers: [] } }));
    const repository = cockpit.workspaces[0]!;
    await page.route('**/api/settings/repositories', (route) =>
      route.fulfill({
        json: {
          repositories: [{ id: repository.id, name: 'Selected workspace', path: repository.root, active: true }],
        },
      }),
    );
    await page.goto(`${cockpit.url}/settings/providers`);
    await expect(page.getByTestId('settings-section-providers')).toBeVisible();
    await expect(page.getByTestId('settings-section-reader-connection')).toHaveCount(0);
    await page.goto(`${cockpit.url}/plugins`);
    await expect(page.getByRole('tab', { name: /Installed/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('heading', { name: /^Default · / })).toBeVisible();
    await page.getByRole('button', { name: 'Independent reader', exact: true }).click();
    const tabs = page.getByRole('tablist', { name: 'Plugin details' });
    await expect(tabs.getByRole('tab', { name: 'Information' })).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab')).toHaveCount(3);
    await expect(page.getByTestId('settings-panel-reader-connection')).toBeHidden();
    await tabs.getByRole('tab', { name: 'Settings' }).click();
    await expect(page).toHaveURL(/#settings$/);
    await expect(page.getByTestId('settings-panel-reader-connection')).toContainText('Host connection panel');
    await expect(page.getByRole('heading', { name: 'Presets', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Reader repository' })).toHaveCount(0);
    await page.goto(`${cockpit.url}/settings/reader-connection`);
    await expect(page).toHaveURL(
      (url) => decodeURIComponent(url.pathname) === '/plugins/local:independent-template' && url.hash === '#settings',
    );
    await expect(page.locator('#settings')).toContainText('Host connection panel');
    await page.goto(`${cockpit.url}/settings/repository-independent-template`);
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname) === '/plugins/local:independent-template' &&
        url.searchParams.get('workspace') === repository.id &&
        url.hash === '#settings',
    );
    await expect(page.locator('#settings')).toContainText(repository.id);
  });
});

for (const template of ['po-template-advanced', 'po-template-elegant', 'po-template-desktop', 'po-template-3d']) {
  test.describe(template, () => {
    test.use({
      assets: 'synced',
      template,
      viewport: { width: 1280, height: 800 },
    });

    test.beforeEach(async ({ page }) => {
      // The shared harness opens Activity. In Studio it is a modal over the plugin page.
      if (template === 'po-template-3d') {
        await page.addInitScript(() => {
          if (location.protocol === 'http:') localStorage.setItem('po.web.dock', 'closed');
        });
      }
      await page.route('**/plugin-settings/view', (route) => route.fulfill({ status: 404, json: {} }));
      await page.route('**/settings/presets', (route) =>
        route.fulfill({
          json: {
            defaultPreset: 'everyday',
            presets: [{ name: 'everyday', description: 'Everyday.', layers: [] }],
            alwaysIncluded: [],
            hash: 'v1',
            defaultHash: 'v1',
          },
        }),
      );
    });

    test('shows the featured plugin and six installed recommendations at phone width', async ({ page, cockpit }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const names = ['spreadsheet', 'team', 'browser', 'video-editor', 'design', 'source-control'];
      const layers = [
        IMAGE_MAKER,
        ...names.map((id) => ({ ...IMAGE_MAKER, id, name: id, packages: ['@agimon-ai/po-' + id] })),
      ].map((layer) => ({ ...layer, baseCatalog: true, installed: true, category: 'creative' }));
      await page.route('**/api/plugins/marketplace/catalog', (route) => route.fulfill({ json: { layers } }));
      await page.goto(cockpit.url + '/plugins?tab=discover');
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      const frame = page.getByTestId('plugin-page-plugins');
      await expect(frame.getByRole('heading', { name: 'Image maker' })).toBeVisible();
      await expect(frame.getByRole('heading', { name: 'Made by Po' })).toBeVisible();
      for (const name of [...names, 'Creative', 'Productivity', 'Development', 'Other']) {
        await expect(frame.getByRole('button', { name, exact: true })).toBeVisible();
      }
      await expect.poll(() => frame.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await frame.getByRole('button', { name: 'Creative', exact: true }).click();
      await expect(frame.getByRole('button', { name: 'Image maker', exact: true })).toBeVisible();
    });
    test('opens Presets and a verified library, then loses access on sign-out', async ({ page, cockpit }) => {
      let signedIn = true;
      const library = '**/marketplace/org-library';
      await page.route(library, (route) =>
        route.fulfill({
          json: signedIn
            ? {
                signedIn,
                offline: false,
                pins: [],
                releases: [
                  {
                    issuer: 'https://po.test',
                    org: 'acme',
                    name: 'field-notes',
                    version: '1.0.0',
                    sha256: 'a'.repeat(64),
                    integrity: 'sha512-YQ==',
                    size: 42,
                    kind: 'agent',
                    removed: false,
                  },
                ],
              }
            : { signedIn },
        }),
      );
      await page.route('**/api/plugins/marketplace/catalog', (route) =>
        route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, baseCatalog: true, installed: true }] } }),
      );
      await page.goto(
        cockpit.url + '/plugins?workspace=' + encodeURIComponent(cockpit.workspaces[0]!.id) + '&scope=workspace',
      );
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      const frame = page.getByTestId('plugin-page-plugins');
      await frame.getByTestId('plugins-preset').click();
      await page.getByTestId('plugins-preset-edit').click();
      await expect(frame.getByRole('list', { name: 'Presets' })).toContainText('everyday');
      await frame.getByRole('button', { name: /^Workspace/ }).click();
      const chooser = page.getByRole('dialog', { name: 'Choose space' });
      await expect(
        chooser.getByRole('group', { name: 'Host' }).getByRole('button', { name: 'this computer' }),
      ).toBeVisible();
      await chooser
        .getByRole('group', { name: 'Global' })
        .getByRole('button', { name: /Organization library/ })
        .click();
      await expect(frame.getByText('field-notes', { exact: true })).toBeVisible();
      await expect(frame.getByRole('button', { name: 'Upload plugin' })).toHaveCount(0);
      signedIn = false;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(frame.getByText(/Organization library unavailable/)).toBeVisible();
      await expect(frame.getByText('field-notes', { exact: true })).toHaveCount(0);
    });
    test('retains a local Settings draft across detail tabs', async ({ page, cockpit }) => {
      await page.route('**/api/plugins/marketplace/catalog', (route) => route.fulfill({ json: { layers: [] } }));
      await page.goto(cockpit.url + '/plugins/local%3Aindependent-template#settings');
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      const draft = page.getByRole('textbox', { name: 'Host connection panel' });
      await draft.fill('unsaved connection');
      const tabs = page.getByRole('tablist', { name: 'Plugin details' });
      for (const name of ['Information', 'Technical']) {
        await tabs.getByRole('tab', { name }).click();
        await expect(draft).toBeHidden();
      }
      await tabs.getByRole('tab', { name: 'Settings' }).click();
      await expect(draft).toHaveValue('unsaved connection');
    });

    test('opens legacy preset membership and preserves bookmark history', async ({ page, cockpit }) => {
      await page.route('**/api/plugins/marketplace/catalog', (route) =>
        route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, baseCatalog: true, installed: true }] } }),
      );
      const workspace = encodeURIComponent(cockpit.workspaces[0]!.id);
      await page.goto(cockpit.url + '/plugins/image-gen?workspace=' + workspace + '&q=image&preset=everyday#presets');
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      const tabs = page.getByRole('tablist', { name: 'Plugin details' });
      const technical = tabs.getByRole('tab', { name: 'Technical' });
      await expect(technical).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel')).toContainText('everyday');
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get('workspace') === cockpit.workspaces[0]!.id &&
          url.searchParams.get('q') === 'image' &&
          url.searchParams.get('preset') === 'everyday',
      );
      const bookmark = page.url();
      await tabs.getByRole('tab', { name: 'Information' }).click();
      await expect(page).toHaveURL(/#information$/);
      await page.goBack();
      await expect(page).toHaveURL(bookmark);
      await expect(technical).toHaveAttribute('aria-selected', 'true');
    });

    test('keeps the filtered catalog and history through Information, Settings and Back', async ({ page, cockpit }) => {
      const mutations: string[] = [];
      await page.route('**/api/plugins/marketplace/catalog', (route) =>
        route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, baseCatalog: true, installed: false }] } }),
      );
      await page.route('**/marketplace/installs', (route) => {
        mutations.push(route.request().method());
        return route.abort();
      });
      await page.goto(
        cockpit.url + '/plugins?workspace=' + encodeURIComponent(cockpit.workspaces[0]!.id) + '&scope=workspace',
      );
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      await page.getByRole('tab', { name: 'Discover' }).click();
      const filter = page.getByRole('searchbox', { name: 'Search plugins' });
      await filter.fill('image');
      await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'image');
      const list = page.url();
      await page.getByRole('button', { name: 'Image maker', exact: true }).click();
      const tabs = page.getByRole('tablist', { name: 'Plugin details' });
      const information = tabs.getByRole('tab', { name: 'Information' });
      const settings = tabs.getByRole('tab', { name: /^Settings/ });
      await expect(information).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByTestId('plugin-page-plugins').getByRole('button', { name: /^Workspace/ })).toBeVisible();
      const preview = page.getByRole('tabpanel').getByRole('img', { name: /lake/i });
      await expect(preview).toBeVisible();
      await expect
        .poll(() =>
          preview.evaluate(
            (node) =>
              node instanceof HTMLImageElement &&
              node.naturalWidth > 0 &&
              new URL(node.currentSrc).origin === location.origin,
          ),
        )
        .toBe(true);
      await expect(page.getByText('Illustration, not generated output.', { exact: true })).toBeVisible();
      await information.press('ArrowRight');
      const technical = tabs.getByRole('tab', { name: 'Technical' });
      await expect(technical).toBeFocused();
      await technical.press('ArrowRight');
      await expect(settings).toBeFocused();
      await expect(information).toHaveAttribute('aria-selected', 'true');
      await settings.press('Enter');
      await expect(page).toHaveURL(/#settings$/);
      await expect(settings).toHaveAttribute('aria-selected', 'true');
      await page.goBack();
      await expect(information).toHaveAttribute('aria-selected', 'true');
      await page.goForward();
      await expect(settings).toHaveAttribute('aria-selected', 'true');
      await page.getByTestId('plugin-page-plugins').getByRole('button', { name: 'Discover', exact: true }).click();
      await expect(page).toHaveURL(list);
      await expect(filter).toHaveValue('image');
      await expect(page.getByRole('tab', { name: 'Discover' })).toHaveAttribute('aria-selected', 'true');
      expect(mutations).toEqual([]);
    });
  });
}

test.describe('external detail', () => {
  test.use({ assets: 'synced' });
  test('waits for a delayed external bookmark and keeps domain actions separate from removal', async ({
    page,
    cockpit,
  }) => {
    const requested = page.waitForRequest('**/plugin-settings/view');
    let release!: () => void;
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/plugins/marketplace/catalog', (route) => route.fulfill({ json: { layers: [] } }));
    await page.route('**/plugin-settings/view', async (route) => {
      await response;
      await route.fulfill({
        json: {
          domains: [{ name: 'research', plugins: ['linear-tools'] }],
          plugins: [
            {
              name: 'linear-tools',
              description: 'Read and update issues.',
              origin: { kind: 'uploaded' },
              skills: ['triage-issue'],
              mcpServers: [],
              hooks: 0,
              domains: ['research'],
              enabled: true,
              deletable: true,
            },
          ],
        },
      });
    });
    await page.goto(cockpit.url + '/plugins/ext%3Alinear-tools?q=linear#domains', { waitUntil: 'domcontentloaded' });
    try {
      await requested;
      await expect(page.getByText(/Loading plugins for/)).toBeVisible();
      await expect(page.getByText("This plugin isn't here")).toHaveCount(0);
    } finally {
      release();
    }
    const tabs = page.getByRole('tablist', { name: 'Plugin details' });
    await expect(tabs.getByRole('tab', { name: 'Technical' })).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname) === '/plugins/ext:linear-tools' && url.searchParams.get('q') === 'linear',
    );
    await expect(page.getByRole('tabpanel')).toContainText('research');
    const turnOff = page.getByRole('button', { name: 'Turn off', exact: true });
    const remove = page.getByRole('button', { name: 'Delete plugin', exact: true });
    await expect(turnOff).toBeVisible();
    await expect(remove).toBeHidden();
    await expect(page.getByText('triage-issue')).toBeVisible();
    await tabs.getByRole('tab', { name: 'Information' }).click();
    await expect(turnOff).toBeHidden();
    await expect(remove).toBeHidden();
    await tabs.getByRole('tab', { name: 'Settings' }).click();
    await expect(turnOff).toBeHidden();
    await remove.click();
    const dialog = page.getByRole('dialog', { name: 'Delete linear-tools?' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(remove).toBeFocused();
  });
});

for (const [locale, settingsLabel] of [
  ['vi', 'Cài đặt'],
  ['zh-CN', '设置'],
] as const) {
  test.describe('phone layout: ' + locale, () => {
    test.use({ assets: 'synced', locale, viewport: { width: 390, height: 844 } });
    test('keeps translated tabs usable and the preview above capabilities', async ({ page, cockpit }) => {
      await page.route('**/api/plugins/marketplace/catalog', (route) =>
        route.fulfill({ json: { layers: [{ ...IMAGE_MAKER, baseCatalog: true, installed: false }] } }),
      );
      // The isolated cockpit mounts locale plugins but does not assemble a host locale catalog.
      // Supply the owning package's real translations through the same wire field as the host.
      const messages = JSON.parse(
        readFileSync(new URL('../../../../core/po-web-dashboard/locales/' + locale + '.json', import.meta.url), 'utf8'),
      ) as Record<string, string>;
      await page.route('**/api/compositions', async (route) => {
        const response = await route.fetch();
        const composition = (await response.json()) as {
          host: { localeCatalogs?: Record<string, Record<string, string>> };
        };
        composition.host.localeCatalogs = { ...composition.host.localeCatalogs, [locale]: messages };
        await route.fulfill({ response, json: composition });
      });
      await page.goto(cockpit.url + '/plugins/image-gen');
      const settings = page.getByRole('tab', { name: settingsLabel, exact: true });
      await expect(settings).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      const panel = page.getByRole('tabpanel');
      const figure = panel.locator('figure');
      await expect(figure).toBeVisible();
      const preview = await figure.boundingBox();
      const capabilities = await panel.locator('figure + section').boundingBox();
      expect(preview!.y + preview!.height).toBeLessThanOrEqual(capabilities!.y);
      await expect.poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await settings.click();
      await expect(page).toHaveURL(/#settings$/);
    });
  });
}
