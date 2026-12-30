import { formatMessage } from '@agimon-ai/po-core/locale';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import {
  webRunActivity,
  webRunToolView,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/webRunToolView';

const t = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);

type Overrides = Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>;
const view = (overrides: Overrides) =>
  webRunToolView(toolMessagePropsFixture({ toolName: 'web_run', ...overrides }).props, t);

describe('web_run renderer view', () => {
  it('targets Codex for openai-codex sign-in failures', () => {
    const authFailure = { kind: 'sign_in_required', providerId: 'openai-codex' };
    expect(view({ result: { content: [], details: { authFailure } } }).authFailure).toEqual({
      kind: 'sign_in_required',
      providerId: 'openai-codex',
    });
  });

  it('summarises the first command and links only http(s) sources', () => {
    expect(
      view({
        args: { search_query: [{ q: 'po' }, { q: 'jade' }] },
        result: {
          content: [{ type: 'text', text: 'x' }],
          details: {
            access: 'live',
            sharedConversation: true,
            sources: [
              { url: 'https://example.com/a', title: '' },
              { url: 'javascript:alert(1)' },
              { url: 'file:///etc' },
              { url: 'http://' },
              { url: 'example.com/no-scheme' },
            ],
          },
        },
      }),
    ).toEqual({
      summary: 'Searched the web for po ...',
      subject: 'po ...',
      access: 'live',
      sharedConversation: true,
      sources: [{ url: 'https://example.com/a', label: 'example.com', domain: 'example.com', title: '' }],
    });
  });

  it('gives each source its domain without www and its own title', () => {
    expect(
      view({
        result: {
          content: [],
          details: { sources: [{ url: 'https://www.example.org/guide', title: ' Colour guide ' }] },
        },
      }).sources,
    ).toEqual([
      { url: 'https://www.example.org/guide', label: 'Colour guide', domain: 'example.org', title: 'Colour guide' },
    ]);
  });

  it('describes open and find actions and ignores unknown details', () => {
    expect(view({ args: { open: [{ ref_id: 'https://example.com' }] }, running: true }).summary).toBe(
      'Opening https://example.com',
    );
    expect(view({ args: { find: [{ ref_id: 'turn0', pattern: 'price' }] } }).summary).toBe("Searched for 'price'");
    expect(view({ args: { find: [{ ref_id: 'https://example.com/a', pattern: 'p' }] } }).subject).toBe(
      "'p' in example.com/a",
    );
    expect(view({ args: { open: [{ ref_id: 'https://example.com/docs' }] } }).subject).toBe('example.com/docs');
    expect(view({ args: {}, result: { content: [], details: { access: 'everything' } } })).toEqual({
      summary: 'Searched the web',
      subject: '',
      access: undefined,
      sharedConversation: false,
      sources: [],
    });
  });
});

describe('web_run activity', () => {
  const sourced = {
    content: [{ type: 'text' as const, text: 'x' }],
    details: { sources: [{ url: 'https://a.test/' }, { url: 'https://b.test/' }] },
  };
  const activity = (overrides: Overrides) =>
    webRunActivity(toolMessagePropsFixture({ toolName: 'web_run', ...overrides }).props, t);

  it('names the query and counts its sources', () => {
    expect(activity({ args: { search_query: [{ q: 'po' }] }, result: sourced })).toEqual([
      'Searched the web for po · 2 sources',
    ]);
  });

  it('keeps a failed call compact', () => {
    expect(activity({ args: { search_query: [{ q: 'po' }] }, isError: true })).toEqual([]);
  });
});

it('localizes presentation without changing sources or result data', () => {
  const props = toolMessagePropsFixture({
    toolName: 'web_run',
    args: { search_query: [{ q: 'Po' }] },
    result: {
      content: [{ type: 'text', text: 'raw result' }],
      details: { access: 'live', sources: [{ url: 'https://example.com/', title: 'Original title' }] },
    },
  }).props;
  const before = JSON.stringify(props.result);
  const translate: typeof t = (key, fallback, vars) =>
    formatMessage(
      (
        {
          'webSearch.searchedQuery': '已搜索网页：{detail}',
          'webSearch.activity.source': '{summary} · {count} 个来源',
        } as Record<string, string>
      )[key] ?? fallback,
      vars,
    );
  expect(webRunActivity(props, translate)).toEqual(['已搜索网页：Po · 1 个来源']);
  expect(webRunToolView(props, translate).sources[0]?.title).toBe('Original title');
  expect(JSON.stringify(props.result)).toBe(before);
});
