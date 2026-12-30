import { MessageItem } from '@agimon-ai/po-web-components';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import { GrepToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/GrepToolMessage';

describe('grep header nested in a card', () => {
  it('truncates the pattern and details and keeps both in titles', () => {
    const { props } = toolMessagePropsFixture({
      toolName: 'grep',
      args: { pattern: 'a-long-pattern', path: 'a/very/long/search/path', limit: 5 },
      running: true,
    });
    const rendered = renderPlugin(
      () => (
        <MessageItem>
          <GrepToolMessage {...props} />
        </MessageItem>
      ),
      props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('class="min-w-0 truncate text-po-text" title="a-long-pattern"');
    expect(rendered.html).toMatch(/class="min-w-0 truncate text-po-faint" title="a\/very\/long\/search\/path/);
  });

  it('omits the default search path', () => {
    const { props } = toolMessagePropsFixture({ toolName: 'grep', args: { pattern: 'x', path: '.' }, running: true });
    const rendered = renderPlugin(GrepToolMessage, props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('· .');
  });
});
