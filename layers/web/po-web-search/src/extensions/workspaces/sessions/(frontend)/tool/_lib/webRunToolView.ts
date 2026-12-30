// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs ext/web-search/src/tool.rs (command_action), core/src/web_search.rs
// (web_search_action_detail) and tui/src/history_cell/search.rs (summary wording).

import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

type Action =
  | { kind: 'search'; detail: string }
  | { kind: 'open'; detail: string }
  | { kind: 'find'; detail: string; pattern: boolean }
  | { kind: 'other' };

export interface WebRunSourceView {
  url: string;
  /** The title, or the host when the source has none. */
  label: string;
  /** The host without a leading `www.`, for a compact source row. */
  domain: string;
  /** The source's own title; empty when it has none. */
  title: string;
}

const ACCESS_LABELS = ['cached', 'indexed', 'live'] as const;
const MAX_URL = 2048;

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    : [];
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/**
 * `URL.canParse` without needing it: React Native's URL has no `canParse` and
 * its constructor accepts almost anything, so an absolute URL must also start
 * with a scheme. In a browser the two checks agree with `URL.canParse`.
 */
function canParse(value: string): boolean {
  if (!SCHEME.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function literalUrl(refId: string): string {
  return canParse(refId) ? refId : '';
}

function queryAction(value: unknown): Action | undefined {
  const queries = entries(value).map((query) => string(query.q));
  if (queries.length === 0) return undefined;
  const first = queries[0]!;
  return { kind: 'search', detail: queries.length > 1 && first ? `${first} ...` : first };
}

function action(args: Record<string, unknown>, t: Translate): Action {
  const search = queryAction(args.search_query) ?? queryAction(args.image_query);
  if (search) return search;
  const url = literalUrl(string(entries(args.open)[0]?.ref_id));
  if (url) return { kind: 'open', detail: url };
  const find = entries(args.find)[0];
  if (find) {
    const pattern = string(find.pattern);
    const page = literalUrl(string(find.ref_id));
    const detail =
      pattern && page
        ? t('webSearch.find.detail', "'{pattern}' in {page}", { pattern, page })
        : pattern
          ? `'${pattern}'`
          : page;
    return { kind: 'find', detail, pattern: !!pattern };
  }
  return { kind: 'other' };
}

function summary(current: Action, completed: boolean, t: Translate): string {
  if (current.kind === 'open')
    return completed
      ? t('webSearch.opened', 'Opened {detail}', { detail: current.detail })
      : t('webSearch.opening', 'Opening {detail}', { detail: current.detail });
  if (current.kind === 'find') {
    if (current.detail)
      return current.pattern
        ? completed
          ? t('webSearch.foundPattern', 'Searched for {detail}', { detail: current.detail })
          : t('webSearch.findingPattern', 'Searching for {detail}', { detail: current.detail })
        : completed
          ? t('webSearch.searchedPageDetail', 'Searched page {detail}', { detail: current.detail })
          : t('webSearch.searchingPageDetail', 'Searching page {detail}', { detail: current.detail });
    return completed ? t('webSearch.searchedPage', 'Searched page') : t('webSearch.searchingPage', 'Searching page');
  }
  const detail = current.kind === 'search' ? current.detail : '';
  if (!detail)
    return completed
      ? t('webSearch.searched', 'Searched the web')
      : current.kind === 'other'
        ? t('webSearch.browsing', 'Browsing the web')
        : t('webSearch.searchingWeb', 'Searching the web');
  return completed
    ? t('webSearch.searchedQuery', 'Searched the web for {detail}', { detail })
    : t('webSearch.searchingQuery', 'Searching the web for {detail}', { detail });
}

/** `details` is re-validated here: only http(s) URLs become links, everything else is ignored. */
function sources(details: unknown): WebRunSourceView[] {
  if (typeof details !== 'object' || details === null) return [];
  return entries((details as { sources?: unknown }).sources).flatMap((source) => {
    const url = string(source.url);
    if (url.length > MAX_URL || !canParse(url)) return [];
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return [];
    const title = string(source.title).trim();
    return [
      { url: parsed.href, label: title || parsed.hostname, domain: parsed.hostname.replace(/^www\./, ''), title },
    ];
  });
}

/** What the command was about, without its verb or URL schemes: the piece a narrow header keeps whole. */
function subject(current: Action): string {
  return current.kind === 'other' ? '' : current.detail.replace(/https?:\/\//g, '');
}

export function webRunToolView(
  { args, result, running }: Pick<ToolMessageRenderProps, 'args' | 'result' | 'running'>,
  t: Translate,
) {
  const details: unknown = result?.details;
  const record = typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {};
  const current = action(args, t);
  const rawAuthFailure = record.authFailure;
  const authFailure =
    rawAuthFailure !== null &&
    typeof rawAuthFailure === 'object' &&
    !Array.isArray(rawAuthFailure) &&
    'kind' in rawAuthFailure &&
    (rawAuthFailure.kind === 'sign_in_required' ||
      rawAuthFailure.kind === 'missing_scope' ||
      rawAuthFailure.kind === 'capability_unavailable') &&
    'providerId' in rawAuthFailure &&
    rawAuthFailure.providerId === 'openai-codex'
      ? {
          kind: rawAuthFailure.kind as 'sign_in_required' | 'missing_scope' | 'capability_unavailable',
          providerId: 'openai-codex' as const,
        }
      : undefined;
  return {
    summary: summary(current, !running, t),
    subject: subject(current),
    access: ACCESS_LABELS.find((label) => label === record.access),
    sharedConversation: record.sharedConversation === true,
    sources: sources(details),
    authFailure,
  };
}

/** The one line a finished or running search leaves in the conversation; a failed call stays compact. */
export function webRunActivity(
  props: Pick<ToolMessageRenderProps, 'args' | 'result' | 'running' | 'isError'>,
  t: Translate,
): string[] {
  if (props.isError) return [];
  const view = webRunToolView(props, t);
  const count = view.sources.length;
  if (count === 0) return [view.summary];
  return [
    count === 1
      ? t('webSearch.activity.source', '{summary} · {count} source', { summary: view.summary, count })
      : t('webSearch.activity.sources', '{summary} · {count} sources', { summary: view.summary, count }),
  ];
}
