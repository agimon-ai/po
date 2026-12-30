import { MessageItem } from '@agimon-ai/po-web-components';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ReadToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/ReadToolMessage';

// Server rendering cannot click a card open, so every item starts expanded here.
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    MessageItem: (props: ComponentProps<typeof actual.MessageItem>) =>
      actual.MessageItem({ ...props, defaultExpanded: true }),
  };
});

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: null });
const render = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) => {
  const { props } = toolMessagePropsFixture({ toolName: 'read', args: { path: 'src/a.ts' }, ...overrides });
  return renderPlugin(ReadToolMessage, props);
};

describe('read header nested in a card', () => {
  it('truncates the details and keeps them in a title', () => {
    const { props } = toolMessagePropsFixture({
      toolName: 'read',
      args: { path: 'src/a/very/long/file.ts', offset: 10, limit: 40 },
      running: true,
    });
    const rendered = renderPlugin(
      () => (
        <MessageItem>
          <ReadToolMessage {...props} />
        </MessageItem>
      ),
      props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('class="min-w-0 truncate text-po-faint" title="from 10 · 40 lines"');
  });
});

describe('read body', () => {
  it('shows the file lines without agent anchors', () => {
    const rendered = render({ result: text('@file src/a.ts#Ab3dE9_x\n1#abc|const a = 1;\n2#def|') });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('const a = 1;');
    expect(rendered.html).not.toContain('#abc|');
    expect(rendered.html).not.toContain('@file');
  });

  it('shows the failure message', () => {
    const rendered = render({ result: text('ENOENT: no such file'), output: 'ENOENT: no such file', isError: true });
    expect(rendered.html).toContain('failed');
    expect(rendered.html).toContain('ENOENT: no such file');
  });

  it('shows running until the result lands, then nothing for an empty result', () => {
    expect(render({ running: true }).html).toContain('running');
    expect(render({}).html).not.toContain('tool-result-read');
    expect(render({ result: text('') }).html).not.toContain('tool-result-read');
  });

  it('shows image results', () => {
    const rendered = render({
      result: { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], details: null },
    });
    expect(rendered.html).toContain('data:image/png;base64,AAAA');
  });
});
