import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({ fontOf: () => '' }));
vi.mock('react-native', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Image: 'img',
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('section', { 'data-testid': testID }, children),
}));

import nativeSetup from '../../src/extensions/(frontend)/onboarding/image-maker.native';
import webSetup from '../../src/extensions/(frontend)/onboarding/image-maker.web';
import { imageViewerTab } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/SessionImages.native';

it('scopes the image viewer tab to its session and reports a missing image', () => {
  const tab = imageViewerTab('one', { id: 'a/b', label: 'Missing' });
  const panel = tab.panel as (props: unknown) => ReactNode;
  expect(tab.id).toBe('image-gen-image-a%2Fb');
  expect(panel({ sessionId: 'two' })).toBeNull();
  const markup = renderPlugin(() => panel({ sessionId: 'one' }), {}).html;
  expect(markup).toContain('session-image-viewer');
  expect(markup).toContain('This image could not be loaded.');
});

it('uses the selected language for missing-image and read-only messages', () => {
  const remove = registerLocaleCatalog('zh-CN', {
    'imageGen.cannotLoad': '无法加载此图片。',
    'imageGen.original': '原始图片，只读。',
  });
  try {
    setLocale('zh-CN');
    const tab = imageViewerTab('one', { id: 'a', label: 'Original label' });
    const panel = tab.panel as (props: unknown) => ReactNode;
    const markup = renderPlugin(() => panel({ sessionId: 'one' }), {}).html;
    expect(markup).toContain('无法加载此图片。');
    expect(markup).toContain('原始图片，只读。');
    expect(markup).toContain('Original label');
    setLocale('en');
    expect(renderPlugin(() => panel({ sessionId: 'one' }), {}).html).toContain('This image could not be loaded.');
  } finally {
    remove();
    resetLocaleForTests();
  }
});

it.each([webSetup, nativeSetup])('checks Codex for Image maker setup on platform %#', async (setup) => {
  const isSignedIn = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const context = {
    pluginId: 'image-maker',
    scope: { scope: 'host' as const },
    request: vi.fn(),
    requestWithStepUp: vi.fn(),
    isSignedIn,
  };
  expect(await setup.status(context)).toEqual({ state: 'needs-setup', detail: 'Sign in to OpenAI Codex.' });
  expect(await setup.status(context)).toEqual({ state: 'ready', detail: 'Signed in to OpenAI Codex.' });
  expect(isSignedIn.mock.calls).toEqual([['openai-codex'], ['openai-codex']]);
});
