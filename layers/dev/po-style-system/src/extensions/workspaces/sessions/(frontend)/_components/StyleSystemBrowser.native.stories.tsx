import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. The shipped phone browser, from a fixture
 * catalog: no story server runs here, so the selected state shows the build
 * status the panel reports when the preview cannot load. The approved target
 * is StyleSystem/Design/Browser (native).
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';
import { initialBrowserSelection, rememberBrowserSelection } from '../_lib/styleSystemBrowser';
import { StyleSystemBrowser } from './StyleSystemBrowser.native';

const BUTTON = 'packages/core/po-web-components/src/components/Button.stories.tsx';
const catalog: StyleSystemCatalogView = {
  projects: [
    {
      appPath: 'apps/dashboard',
      configPath: 'apps/dashboard/style-system.config.yaml',
      preset: 'web-app',
      settings: { viewport: { width: 1280, height: 800 } },
      provenance: { presets: ['web-app'] },
    },
    {
      appPath: 'apps/broken',
      configPath: 'apps/broken/style-system.config.yaml',
      settings: {},
      provenance: { presets: [] },
      error: 'Config unreadable: unknown preset',
    },
  ],
  components: [
    {
      title: 'Components/Button',
      storyPath: BUTTON,
      tags: ['style-system'],
      shared: true,
      exports: [{ exportName: 'Playground' }, { exportName: 'Disabled' }],
    },
    {
      title: 'StyleSystem/Combobox',
      storyPath: 'layers/dev/po-style-system/src/Combobox.stories.tsx',
      tags: ['style-system'],
      shared: true,
      exports: [{ exportName: 'Playground' }],
    },
  ],
  diagnostics: [{ path: 'apps/broken/style-system.config.yaml', message: 'Unknown preset: missing' }],
  truncated: false,
};

rememberBrowserSelection('native-story-no-project', {
  ...initialBrowserSelection(),
  storyPath: BUTTON,
  storyExport: 'Playground',
});
rememberBrowserSelection('native-story-selected', {
  ...initialBrowserSelection(),
  storyPath: BUTTON,
  storyExport: 'Playground',
  appPath: 'apps/dashboard',
});

function Phone({ children }: { children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  // ponytail: oxlint's type pass misses src/types/unistyles.native.d.ts; drop the cast once it sees it.
  UnistylesRuntime.setTheme('dark' as never);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>{children}</View>
    </PoNativeProvider>
  );
}

function Browser({
  sessionId,
  initialCatalog = catalog,
}: {
  sessionId: string;
  initialCatalog?: StyleSystemCatalogView;
}) {
  return (
    <Phone>
      <StyleSystemBrowser
        {...(slotPropsFixture({ sessionId }).props as unknown as Parameters<typeof StyleSystemBrowser>[0])}
        initialCatalog={initialCatalog}
      />
    </Phone>
  );
}

const meta = {
  title: 'StyleSystem/Browser (native)',
  component: StyleSystemBrowser,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = { render: () => <Browser sessionId="native-story-nothing" /> };
export const NoProject = { render: () => <Browser sessionId="native-story-no-project" /> };
export const Selected = { render: () => <Browser sessionId="native-story-selected" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { width: 402, minHeight: 852, backgroundColor: theme.colors.bg },
}));

const largeCatalog: StyleSystemCatalogView = {
  ...catalog,
  components: Array.from({ length: 80 }, (_, index) => ({
    ...catalog.components[index % catalog.components.length]!,
    title: `Component ${index + 1}`,
    storyPath: `packages/core/fixtures/Component${index + 1}.stories.tsx`,
  })),
};
/** Lands on the searchable list; scroll or search to reach the final match. */
export const LargeCatalog = {
  tags: ['mockup'],
  render: () => <Browser sessionId="native-story-large-catalog" initialCatalog={largeCatalog} />,
};
