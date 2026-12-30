import { parseNativeTemplate } from '@agimon-ai/po-core/native';
import { bindBundledNativeTemplates, bundledNativeTemplate } from '@agimon-ai/po-web-dashboard/core';
import { afterEach, expect, it, vi } from 'vitest';

// The real plugin, with the phone's runtime modules stubbed: this checks the contract wiring, not rendering.
vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries(
    [
      'AlertIcon',
      'Badge',
      'Button',
      'CheckIcon',
      'ChevronDownIcon',
      'ChevronRightIcon',
      'Dot',
      'EditIcon',
      'EmptyState',
      'FileIcon',
      'FolderIcon',
      'fontOf',
      'GlobeIcon',
      'LoadingState',
      'SearchIcon',
      'HelpIcon',
      'SegmentedControl',
      'Sheet',
      'SheetBody',
      'SheetContent',
      'SheetHeader',
      'SheetTitle',
      'SparklesIcon',
      'Spinner',
      'TerminalIcon',
      'WorkflowIcon',
      'WrenchIcon',
    ].map((name) => [name, () => null]),
  ),
);
vi.mock('@agimon-ai/po-native-dashboard', () => ({
  SessionScreen: () => null,
  SessionsScreen: () => null,
  ChildConversationScreen: () => null,
}));

import { nativePlugin } from '../../generated/native';

afterEach(() => bindBundledNativeTemplates([]));

it('parses as a v2 phone layout with both screens at every scope', () => {
  for (const scope of ['host', 'workspace', 'session'] as const) {
    const entries = nativePlugin[scope]?.nativeTemplates ?? [];
    expect(entries.map((entry) => parseNativeTemplate(entry)?.id)).toEqual(['po-template-elegant']);
  }
});

it('resolves from the phone bundle, so the phone draws it before pairing and offline', () => {
  bindBundledNativeTemplates([nativePlugin]);
  const template = bundledNativeTemplate('po-template-elegant');
  expect(template?.screens.sessions).toBeTypeOf('function');
  expect(template?.screens.session).toBeTypeOf('function');
  expect(template?.screens.childConversation).toBeTypeOf('function');
  expect(template?.screens.childConversation?.name).toBe('ElegantChildConversation');
});
