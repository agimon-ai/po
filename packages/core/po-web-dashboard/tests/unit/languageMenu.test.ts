import { defineWebPlugin, resetLocaleForTests } from '@agimon-ai/po-core/web';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@agimon-ai/po-web-components';
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LanguageMenu } from '../../src/web/components/LanguageMenu';
import { installHostWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';

const selectLocale = vi.fn();
vi.mock('../../src/web/stores/localeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/stores/localeStore')>()),
  selectLocale: (tag: string | null) => selectLocale(tag),
  storedLocale: () => undefined,
}));

type Node = ReactElement<{ children?: ReactNode; value?: string; lang?: string; onValueChange?: (v: string) => void }>;

function walk(node: ReactNode): Node[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement(child) ? [child as Node, ...walk((child as Node).props.children)] : [],
  );
}

/** The menu's element tree, read inside a render so its hooks run. */
function menuNodes(props: { followBrowser?: boolean } = {}): { nodes: Node[]; label: string } {
  let nodes: Node[] = [];
  let label = '';
  function Capture() {
    nodes = walk(
      LanguageMenu({
        ...props,
        children: (text) => {
          label = text;
          return createElement('button', { type: 'button' });
        },
      }),
    );
    return null;
  }
  renderToStaticMarkup(createElement(Capture));
  return { nodes, label };
}

describe('LanguageMenu', () => {
  afterEach(() => {
    resetWebPlugins();
    resetLocaleForTests();
    selectLocale.mockClear();
  });

  it('offers follow-browser, English and each pack, and maps follow-browser to null', () => {
    installHostWebPlugins([
      defineWebPlugin({
        id: 'zh',
        host: { locales: [{ name: 'zh-CN', label: 'Chinese', nativeLabel: '简体中文', messages: {} }] },
      }),
    ]);
    const { nodes, label } = menuNodes();
    expect(label).toBe('Language: English');
    const items = nodes.filter((node) => node.type === DropdownMenuRadioItem);
    expect(items.map((item) => [item.props.value, item.props.lang])).toEqual([
      ['system', undefined],
      ['en', 'en'],
      ['zh-CN', 'zh-CN'],
    ]);
    const group = nodes.find((node) => node.type === DropdownMenuRadioGroup)!;
    expect(group.props.value).toBe('system');
    group.props.onValueChange!('zh-CN');
    group.props.onValueChange!('system');
    expect(selectLocale.mock.calls).toEqual([['zh-CN'], [null]]);
  });

  it('leaves out follow-browser for onboarding and selects the current language', () => {
    const { nodes } = menuNodes({ followBrowser: false });
    const items = nodes.filter((node) => node.type === DropdownMenuRadioItem);
    expect(items.map((item) => item.props.value)).toEqual(['en']);
    const group = nodes.find((node) => node.type === DropdownMenuRadioGroup)!;
    expect(group.props.value).toBe('en');
  });
});
