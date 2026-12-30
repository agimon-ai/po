import { expect, test } from '../support/cockpit';

// The context face reads the same footer status line the composer chips read,
// so these drive it the way Po really publishes it rather than seeding a
// store directly.
const status = (statusKey: string, statusText?: string) => ({
  type: 'extension_ui_request',
  id: `st-${statusKey}-${Math.random()}`,
  method: 'setStatus',
  statusKey,
  ...(statusText === undefined ? {} : { statusText }),
});

const SELECTION = '[copilot]:development,testing';

test('opens on activity and offers context beside it', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);

  await expect(page.getByTestId('activity-dock')).toBeVisible();
  await expect(page.getByTestId('dock-tab-activity')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('dock-tab-context')).toHaveAttribute('data-active', 'false');
  await expect(page.getByTestId('activity-scroll')).toBeVisible();
  await expect(page.getByTestId('context-panel')).toBeHidden();
});

test('swaps the dock body for the composition without losing the dock', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);

  await page.getByTestId('dock-tab-context').click();

  await expect(page.getByTestId('context-panel')).toBeVisible();
  await expect(page.getByTestId('activity-scroll')).toBeHidden();
  // The frame survives the swap: the dock and its hide control are host-owned.
  await expect(page.getByTestId('activity-dock')).toBeVisible();
  await expect(page.getByTestId('activity-close')).toBeVisible();
});

test('groups the active preset and its domains under # heads', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-preset', SELECTION));
  await page.getByTestId('dock-tab-context').click();

  await expect(page.getByTestId('context-group-copilot')).toBeVisible();
  await expect(page.getByTestId('context-group-development')).toBeVisible();
  await expect(page.getByTestId('context-group-testing')).toBeVisible();
  await expect(page.getByTestId('context-group-copilot')).toHaveAttribute('data-kind', 'preset');
  await expect(page.getByTestId('context-group-development')).toHaveAttribute('data-kind', 'domain');
  await expect(page.getByTestId('context-empty')).toBeHidden();
});

test('says so plainly when the session has published no composition', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);

  await page.getByTestId('dock-tab-context').click();

  await expect(page.getByTestId('context-empty')).toBeVisible();
});

test.describe('with the synced MCP context contribution', () => {
  test.use({ assets: 'synced' });

  test('opens account-specific direct MCP schemas without duplicating context costs', async ({ page, cockpit }) => {
    const requests: { server: string; tool: string }[] = [];
    await page.route('**/plugins/mcp-session/tool?*', async (route) => {
      const url = new URL(route.request().url());
      const server = url.searchParams.get('server') ?? '';
      const tool = url.searchParams.get('tool') ?? '';
      requests.push({ server, tool });
      await route.fulfill({
        json: {
          server,
          tool,
          piName: `${server}_search`,
          description: `Search the ${server} account.`,
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          tokens: 180,
          ...(server === 'work'
            ? { warnings: [{ source: 'work/search', path: '/value', message: 'Expected string' }] }
            : {}),
        },
      });
    });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    cockpit.session.emit(
      status(
        'po-mcp-session-auth',
        JSON.stringify(
          ['personal', 'work'].map((name) => ({
            name,
            state: 'connected',
            tools: [{ name: 'search', piName: `${name}_search`, tokens: 180 }],
          })),
        ),
      ),
    );
    cockpit.session.emit({
      type: 'entry_appended',
      entry: {
        type: 'custom',
        id: 'mcp-accounts',
        customType: 'po-context',
        data: {
          version: 1,
          revision: 1,
          estimator: 'gpt-tokenizer',
          totalTokens: 360,
          inactiveTokens: 0,
          groups: [
            {
              id: 'core',
              label: 'core',
              kind: 'core',
              tokens: 360,
              inactiveTokens: 0,
              items: ['personal', 'work'].map((owner) => ({
                name: `${owner}_search`,
                itemKind: 'tool',
                source: 'mcp',
                owner,
                tokens: 180,
                active: true,
              })),
            },
          ],
        },
      },
    });
    await page.getByTestId('dock-tab-context').click();
    await expect(page.getByTestId('context-total')).toHaveText('~360');
    await page.getByRole('button', { name: 'Open schema for work_search', exact: true }).press('Enter');
    const dialog = page.getByTestId('mcp-tool-detail-dialog');
    await expect(dialog.getByRole('heading', { name: 'work_search', exact: true })).toBeVisible();
    await expect(dialog).toContainText('Search the work account.');
    await expect(dialog.getByTestId('mcp-tool-detail-schema')).toContainText('"query"');
    await expect(dialog).toContainText('Estimated schema cost: ~180 tokens.');
    await expect(dialog.getByRole('region', { name: 'Tool warnings' })).toContainText('Expected string');
    expect(requests).toEqual([{ server: 'work', tool: 'search' }]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'Open schema for personal_search', exact: true }).click();
    await expect(dialog).toContainText('Search the personal account.');
    await expect(dialog.getByRole('heading', { name: 'personal_search', exact: true })).toBeVisible();
    await expect(dialog.getByRole('region', { name: 'Tool warnings' })).toHaveCount(0);
    expect(requests).toEqual([
      { server: 'work', tool: 'search' },
      { server: 'personal', tool: 'search' },
    ]);
  });

  test('shows zero-tool auth needs, sends one exact keyboard request, and follows live status changes', async ({
    page,
    cockpit,
  }) => {
    const serverName = 'pencil/v2 --profile=review';
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();

    cockpit.session.emit(status('po-mcp-session-auth', JSON.stringify([{ name: serverName, state: 'needs-auth' }])));
    await page.getByTestId('dock-tab-context').click();

    await expect(page.getByTestId('context-empty')).toBeVisible();
    const auth = page.getByTestId('context-mcp-auth');
    await expect(auth).toBeVisible();
    const serverList = auth.getByRole('list', { name: 'External MCP servers Po uses', exact: true });
    const serverRow = serverList.getByRole('listitem').filter({ hasText: serverName });
    await expect(serverRow).toHaveCount(1);

    const authorize = serverRow.getByRole('button', { name: `Authorize ${serverName}`, exact: true });
    await expect(authorize).toBeEnabled();
    const commandOffset = cockpit.session.received.length;
    await authorize.press('Enter');

    await expect
      .poll(() => cockpit.session.received.slice(commandOffset).filter((frame) => frame.type === 'prompt'))
      .toEqual([{ type: 'prompt', message: `/mcp auth ${serverName}`, streamingBehavior: 'steer' }]);

    cockpit.session.emit(status('po-mcp-session-auth', ''));
    await expect(auth).toBeVisible();
    await expect(serverList.getByRole('listitem')).toHaveCount(0);
    await expect(auth).not.toContainText(serverName);

    cockpit.session.emit(status('po-mcp-session-auth', JSON.stringify([{ name: 'linear', state: 'needs-auth' }])));
    await expect(auth).toBeVisible();
    await expect(serverList.getByRole('listitem')).toHaveCount(1);
    await expect(serverList).toContainText('linear');
    await expect(serverList).not.toContainText(serverName);
  });
  test('opens OAuth in a new tab and keeps a copyable manual link inline', async ({ page, cockpit }) => {
    let copiedOAuthLink: string | undefined;
    await page.context().route('https://auth.example.test/**', (route) => route.fulfill({ body: 'Provider sign-in' }));
    await page.exposeFunction('captureCopiedOAuthLink', (value: string) => {
      copiedOAuthLink = value;
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value: string) => {
            await (
              window as unknown as { captureCopiedOAuthLink: (value: string) => Promise<void> }
            ).captureCopiedOAuthLink(value);
          },
        },
      });
    });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    cockpit.session.emit(
      status('po-mcp-session-auth', JSON.stringify([{ name: 'agiflow-mcp', state: 'failed', oauthEligible: true }])),
    );
    await page.getByTestId('dock-tab-context').click();
    const auth = page.getByTestId('context-mcp-auth');
    const serverList = auth.getByRole('list', { name: 'External MCP servers Po uses', exact: true });
    const serverRow = serverList.getByRole('listitem').filter({ hasText: 'agiflow-mcp' });
    const authorize = serverRow.getByRole('button', { name: 'Authorize agiflow-mcp', exact: true });
    await expect(authorize).toBeEnabled();
    const popupPromise = page.waitForEvent('popup');
    await authorize.click();
    const popup = await popupPromise;
    await expect(serverRow).toContainText('Preparing sign-in…');
    await expect
      .poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt'))
      .toEqual([{ type: 'prompt', message: '/mcp auth agiflow-mcp', streamingBehavior: 'steer' }]);
    const authorizationUrl = 'https://auth.example.test/oauth?state=example&code_challenge=test';
    cockpit.session.emit(
      status(
        'po-mcp-session-auth',
        JSON.stringify([{ name: 'agiflow-mcp', state: 'needs-auth', oauthEligible: true, authorizationUrl }]),
      ),
    );
    await expect(popup).toHaveURL(authorizationUrl);
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    await expect(serverRow.getByRole('link', { name: 'open authorization page' })).toHaveAttribute(
      'href',
      authorizationUrl,
    );
    await serverRow.getByRole('button', { name: 'copy link' }).click();
    await expect(serverRow).toContainText('Link copied.');
    await expect(serverRow.getByRole('textbox', { name: 'OAuth authorization URL' })).toHaveValue(authorizationUrl);
    expect(copiedOAuthLink).toBe(authorizationUrl);
    cockpit.session.emit(
      status('po-mcp-session-auth', JSON.stringify([{ name: 'agiflow-mcp', state: 'connected', oauthEligible: true }])),
    );
    await expect(serverRow).toContainText('Connected');
    await expect(serverRow.getByRole('textbox')).toHaveCount(0);
    await expect(serverRow.getByRole('link', { name: 'open authorization page' })).toHaveCount(0);
    expect(popup.isClosed()).toBe(false);
    await expect(serverList).toContainText('agiflow-mcp');
    await expect(serverList).toContainText('Connected');
    const pageCount = page.context().pages().length;
    await serverRow.getByRole('button', { name: 'Actions for agiflow-mcp', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Sign in for Current environment', exact: true })).toBeVisible();
    expect(page.context().pages()).toHaveLength(pageCount);
    expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(1);
    await page.getByRole('menuitem', { name: 'Disconnect this session', exact: true }).click();
    await expect
      .poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt'))
      .toEqual([
        { type: 'prompt', message: '/mcp auth agiflow-mcp', streamingBehavior: 'steer' },
        { type: 'prompt', message: '/mcp disconnect agiflow-mcp', streamingBehavior: 'steer' },
      ]);
    expect(page.context().pages()).toHaveLength(pageCount);
    cockpit.session.emit(
      status('po-mcp-session-auth', JSON.stringify([{ name: 'agiflow-mcp', state: 'closed', oauthEligible: true }])),
    );
    await expect(serverRow).toContainText('closed');
    await serverRow.getByRole('button', { name: 'Actions for agiflow-mcp', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Disconnect this session', exact: true })).toHaveCount(0);
    const retryPopupPromise = page.waitForEvent('popup');
    await page.getByRole('menuitem', { name: 'Sign in for Current environment', exact: true }).click();
    const retryPopup = await retryPopupPromise;
    await expect.poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(3);
    expect(cockpit.session.received.filter((frame) => frame.type === 'prompt').at(-1)).toEqual({
      type: 'prompt',
      message: '/mcp auth agiflow-mcp',
      streamingBehavior: 'steer',
    });
    await serverRow.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.poll(() => retryPopup.isClosed()).toBe(true);
    await expect.poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(4);
    expect(cockpit.session.received.filter((frame) => frame.type === 'prompt').at(-1)).toEqual({
      type: 'prompt',
      message: '/mcp disconnect agiflow-mcp',
      streamingBehavior: 'steer',
    });
    await popup.close();
  });

  test('keeps manual authorization usable when popups and clipboard are blocked', async ({ page, cockpit }) => {
    await page.addInitScript(() => {
      window.open = () => null;
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw new Error('permission denied');
          },
        },
      });
    });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    const authorizationUrl = 'https://auth.example.test/oauth?state=manual';
    cockpit.session.emit(
      status(
        'po-mcp-session-auth',
        JSON.stringify([{ name: 'agiflow-mcp', state: 'needs-auth', oauthEligible: true }]),
      ),
    );
    await page.getByTestId('dock-tab-context').click();
    const auth = page.getByTestId('context-mcp-auth');
    const serverRow = auth
      .getByRole('list', { name: 'External MCP servers Po uses', exact: true })
      .getByRole('listitem')
      .filter({ hasText: 'agiflow-mcp' });
    const authorize = serverRow.getByRole('button', { name: 'Authorize agiflow-mcp', exact: true });
    await expect(authorize).toBeEnabled();
    await authorize.click();
    await expect(serverRow).toContainText('New tab blocked. Open the link when ready.');
    await expect
      .poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt'))
      .toEqual([{ type: 'prompt', message: '/mcp auth agiflow-mcp', streamingBehavior: 'steer' }]);
    cockpit.session.emit(
      status(
        'po-mcp-session-auth',
        JSON.stringify([{ name: 'agiflow-mcp', state: 'connecting', oauthEligible: true, authorizationUrl }]),
      ),
    );
    await expect(serverRow.getByRole('button', { name: 'Authorize agiflow-mcp', exact: true })).toHaveCount(0);
    await expect(serverRow.getByRole('link', { name: 'open authorization page' })).toHaveAttribute(
      'href',
      authorizationUrl,
    );
    await serverRow.getByRole('button', { name: 'copy link' }).click();
    await expect(serverRow).toContainText('copy it manually');
    await expect(serverRow.getByRole('textbox', { name: 'OAuth authorization URL' })).toHaveValue(authorizationUrl);
    expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toEqual([
      { type: 'prompt', message: '/mcp auth agiflow-mcp', streamingBehavior: 'steer' },
    ]);
  });
});
test('reports the estimate as an estimate', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-preset', SELECTION));
  await page.getByTestId('dock-tab-context').click();

  // An unpriced inventory shows a placeholder, not a confident zero.
  await expect(page.getByTestId('context-total')).toHaveText('-');
  await expect(page.getByTestId('context-panel')).toContainText('Not a billed total');
});

// A row is a question as much as a figure, so it has to be answerable. The
// headless fixture behind these tests serves no package API, which is exactly the
// case a reader must not be left staring at a spinner for.
test('opens a row and says so when the session cannot describe it', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: 'ctx-1',
      customType: 'po-context',
      data: {
        version: 1,
        revision: 1,
        estimator: 'gpt-tokenizer',
        totalTokens: 153,
        inactiveTokens: 0,
        groups: [
          {
            id: 'core',
            label: 'core',
            kind: 'core',
            tokens: 153,
            inactiveTokens: 0,
            items: [
              {
                name: 'read',
                itemKind: 'tool',
                source: 'extension',
                owner: '@agimon-ai/po-read',
                tokens: 153,
                active: true,
              },
              {
                name: 'po-development',
                itemKind: 'skill',
                source: 'extension',
                owner: '@agimon-ai/po-read',
                tokens: 0,
                active: true,
              },
            ],
          },
        ],
      },
    },
  });
  await page.getByTestId('dock-tab-context').click();

  await expect(page.getByTestId('context-row-read')).toContainText('tool');
  await expect(page.getByTestId('context-row-po-development')).toContainText('skill');
  const owner = page.getByTestId('context-owner-@agimon-ai/po-read');
  await owner.press('Enter');
  await expect(page.getByTestId('context-row-read')).toBeHidden();
  const search = page.getByRole('searchbox', { name: 'Find in context' });
  await search.fill('READ');
  await expect(page.getByTestId('context-row-read')).toBeVisible();
  await expect(page.getByTestId('context-total')).toHaveText('~153');
  await search.fill('po-development');
  await expect(page.getByTestId('context-row-read')).toHaveCount(0);
  await expect(page.getByTestId('context-row-po-development')).toBeVisible();
  await search.fill('no such tool');
  await expect(page.getByText('No matches', { exact: true })).toBeVisible();
  await expect(page.getByTestId('context-total')).toHaveText('~153');
  await search.fill('');
  await expect(page.getByTestId('context-row-read')).toBeVisible();
  await page.getByTestId('context-row-read').click();

  await expect(page.getByTestId('context-item-dialog')).toBeVisible();
  await expect(page.getByTestId('context-item-title')).toHaveText('read');
  await expect(page.getByTestId('context-item-error')).toBeVisible();
});

// The prompt is the largest thing the composition carries and the only one the
// panel could not show. Its figure sits apart from the total on purpose: the
// tool prose priced in the groups is inside this same text.
test('offers the system prompt without adding it to the total', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: 'ctx-2',
      customType: 'po-context',
      data: {
        version: 1,
        revision: 1,
        estimator: 'gpt-tokenizer',
        totalTokens: 153,
        inactiveTokens: 0,
        systemPrompt: { tokens: 9300, stage: 'effective' },
        groups: [
          {
            id: 'core',
            label: 'core',
            kind: 'core',
            tokens: 153,
            inactiveTokens: 0,
            items: [
              {
                name: 'read',
                itemKind: 'tool',
                source: 'extension',
                owner: '@agimon-ai/po-read',
                tokens: 153,
                active: true,
              },
            ],
          },
        ],
      },
    },
  });
  await page.getByTestId('dock-tab-context').click();

  const prompt = page.getByTestId('context-system-prompt');
  await expect(prompt).toContainText('System prompt');
  await expect(prompt).toContainText('~9,300');
  await expect(page.getByTestId('context-total')).toHaveText('~153');

  await prompt.click();

  await expect(page.getByTestId('context-item-dialog')).toBeVisible();
  await expect(page.getByTestId('context-item-title')).toHaveText('system prompt');
});

test('names the prompt as the base one before a turn has built one', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: 'ctx-3',
      customType: 'po-context',
      data: {
        version: 1,
        revision: 1,
        estimator: 'gpt-tokenizer',
        totalTokens: 0,
        inactiveTokens: 0,
        systemPrompt: { tokens: 4200, stage: 'base' },
        groups: [{ id: 'copilot', label: 'copilot', kind: 'preset', tokens: 0, inactiveTokens: 0, items: [] }],
      },
    },
  });
  await page.getByTestId('dock-tab-context').click();

  await expect(page.getByTestId('context-system-prompt')).toContainText('System prompt (base)');
});
