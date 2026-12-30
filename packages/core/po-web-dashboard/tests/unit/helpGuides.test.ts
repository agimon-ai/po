import {
  defineWebPlugin,
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
  type DockFaceContribution,
  type SlotDeclaration,
  type SlotFillContribution,
} from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';

import {
  activateWebPluginSession,
  installSessionWebPlugins,
  pluginDockFaces,
  resetWebPlugins,
  webPluginDiagnostics,
} from '../../src/web/lib/pluginRegistry';
import { pluginSlotProps } from '../../src/web/lib/pluginSlotProps';
import { sessionModes } from '../../src/web/stores/fileLinkModesStore';
import { dropSessionStore, sessionStoreFor, setSessionStreamed } from '../../src/web/stores/sessionStore';

const root = new URL('../../../../../', import.meta.url);
const helpRoot = 'packages/modes/po-help/src/extensions/workspaces/sessions/(frontend)';
const { helpGuidesSlot }: { helpGuidesSlot: SlotDeclaration } = await import(
  new URL('packages/modes/po-help/src/types/helpGuides.ts', root).href
);
const { default: face }: { default: DockFaceContribution } = await import(
  new URL(`${helpRoot}/dock/help.web.tsx`, root).href
);
const owners = [
  ['help', 'packages/modes/po-help', 'Help'],
  ['artifact', 'packages/foundations/po-artifact', 'Artifacts'],
  ['calendar', 'layers/automation/po-calendar', 'Calendar'],
  ['goal', 'packages/modes/po-goal', 'Goal'],
  ['author', 'packages/foundations/po-author', 'Author'],
];
const contributors = await Promise.all(
  owners.map(async ([id, path, label]) => {
    const { default: fill }: { default: SlotFillContribution } = await import(
      new URL(`${path}/src/extensions/workspaces/sessions/(frontend)/fill/${label}.help.guides.web.ts`, root).href
    );
    return defineWebPlugin({ id, session: { fills: [fill] } });
  }),
);
const help = defineWebPlugin({
  id: 'help',
  session: { slots: [helpGuidesSlot], dockFaces: [face], fills: contributors[0].session?.fills },
});
const plugins = [help, ...contributors.slice(1)];
const propsFor = (id: string) =>
  pluginSlotProps(
    id,
    () => undefined,
    {},
    { open: () => undefined, close: () => undefined },
    () => undefined,
    () => undefined,
  );

afterEach(() => {
  resetLocaleForTests();
  resetWebPlugins();
  for (const id of ['help-one', 'help-two']) {
    setSessionStreamed(id, false);
    dropSessionStore(id);
  }
});

it('shows Help independently of its mode, with categories for browsing and flat search results', async () => {
  installSessionWebPlugins('help-one', plugins);
  activateWebPluginSession('help-one');
  setSessionStreamed('help-one', true);
  expect(sessionModes.active('help-one')).toEqual([]);
  const props = propsFor('help-one');
  expect(props.slotData(helpGuidesSlot).map((fill) => fill.pluginId)).toEqual(owners.map(([id]) => id));
  expect(
    pluginDockFaces().filter(
      (item) => item.requiredMode === undefined || sessionModes.active('help-one').includes(item.requiredMode),
    ),
  ).toEqual([face]);
  sessionStoreFor('help-one').setState((state) => ({
    ...state,
    modes: {
      version: 1,
      revision: 1,
      modes: [
        { id: 'help', label: 'Help', description: '', order: 0, activation: 'active', condition: 'ready', actions: [] },
      ],
    },
  }));
  expect(
    pluginDockFaces().filter(
      (item) => item.requiredMode === undefined || sessionModes.active('help-one').includes(item.requiredMode),
    ),
  ).toEqual([face]);
  const html = renderToStaticMarkup(createElement(face.panel, props));
  expect(html).toContain('Start here');
  expect(html).toContain('Plan and steer work');
  expect(html).toContain('Files and documents');
  expect(html).toContain('What does Help mode do?');
  expect(html).not.toContain('How do I set a goal or token budget?');
  const { HelpGuidesPanel } = await import(new URL(`${helpRoot}/dock/_components/HelpGuidesPanel.tsx`, root).href);
  const search = renderToStaticMarkup(
    createElement(HelpGuidesPanel, { fills: props.slotData(helpGuidesSlot), initialQuery: 'token budget' }),
  );
  expect(search).toContain('How do I set a goal or token budget?');
  expect(search).not.toContain('Plan and steer work');
  sessionStoreFor('help-one').setState((state) => ({ ...state, modes: { version: 1, revision: 2, modes: [] } }));
  expect(
    pluginDockFaces().filter(
      (item) => item.requiredMode === undefined || sessionModes.active('help-one').includes(item.requiredMode),
    ),
  ).toEqual([face]);
});

it('renders contributed guide text in the active locale after the fills are registered', async () => {
  installSessionWebPlugins('help-one', plugins);
  activateWebPluginSession('help-one');
  const props = propsFor('help-one');
  expect(renderToStaticMarkup(createElement(face.panel, props))).toContain('What does Help mode do?');
  const { default: messages } = await import(new URL('packages/modes/po-help/locales/vi.json', root).href, {
    with: { type: 'json' },
  });
  registerLocaleCatalog('vi', messages);
  setLocale('vi');
  const markup = renderToStaticMarkup(createElement(face.panel, props));
  expect(markup).toContain('Bắt đầu tại đây');
  expect(markup).toContain('Chế độ Trợ giúp làm gì?');
  expect(markup).not.toContain('What does Help mode do?');
});

it('withdraws a contributor only in the session whose composition changed', () => {
  installSessionWebPlugins('help-one', plugins);
  installSessionWebPlugins('help-two', [help]);
  const one = propsFor('help-one');
  expect(one.slotData(helpGuidesSlot)).toHaveLength(5);
  expect(propsFor('help-two').slotData(helpGuidesSlot)).toHaveLength(1);
  installSessionWebPlugins(
    'help-one',
    plugins.filter((plugin) => plugin.id !== 'goal'),
  );
  expect(one.slotData(helpGuidesSlot).map((fill) => fill.pluginId)).toEqual(['help', 'artifact', 'calendar', 'author']);
  expect(
    propsFor('help-two')
      .slotData(helpGuidesSlot)
      .map((fill) => fill.pluginId),
  ).toEqual(['help']);
});

it('rejects a malformed fill with a diagnostic without losing valid guides', () => {
  installSessionWebPlugins('help-one', [
    ...plugins,
    defineWebPlugin({
      id: 'bad-guides',
      session: {
        fills: [
          {
            id: 'bad',
            slot: 'help.guides',
            data: { version: 1, label: 'Bad', guides: [{ id: '', question: 'Broken?', answer: '' }] },
          },
        ],
      },
    }),
  ]);
  activateWebPluginSession('help-one');
  expect(propsFor('help-one').slotData(helpGuidesSlot)).toHaveLength(5);
  expect(webPluginDiagnostics()).toEqual(
    expect.arrayContaining([expect.objectContaining({ pluginId: 'bad-guides', kind: 'rejected-fill' })]),
  );
});
