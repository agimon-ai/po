import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { slotPropsFixture, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import {
  backgroundScripts,
  requestScriptStop,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsStore';
import { BackgroundScriptsSection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BackgroundScriptsSection';
import { DiscoverToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/DiscoverToolCard';
import { ExecCancelToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/ExecCancelToolCard';
import {
  ExecToolCard,
  execToolOutputs,
  type RenderNestedTool,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/ExecToolCard';
import {
  callArgsSummary,
  execActivity,
  discoverSummary,
  discoverView,
  execCancelView,
  execCalls,
  execErrorLine,
  execOutputFormat,
  execResultView,
  execState,
  execSummary,
  readsAsDocument,
  returnSummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/execToolView';

const text = (value: string) => ({ type: 'text', text: value });
const SAVED = 'Saved as session:exec-7 (/tmp/s/codemode/exec-7.ts)';

afterEach(() => resetLocaleForTests());

it('localizes Discover and Exec presentation while keeping code, namespaces and returned text unchanged', () => {
  registerLocaleCatalog('zh-CN', {
    'codemode.ui.availableToolsAndScripts': '可用工具和脚本',
    'codemode.ui.searchToolsFor': '搜索“{query}”的工具',
    'codemode.ui.toolsInNamespace': '{namespace} 中的工具',
    'codemode.ui.scriptLabel': '脚本',
    'codemode.ui.codeLabel': '代码',
    'codemode.ui.returnedLabel': '返回值',
    'codemode.ui.callCountOne': '{count} 次调用',
    'codemode.ui.scriptCallsLabel': '脚本调用',
  });
  setLocale('zh-CN');
  expect(discoverSummary({}, t)).toBe('可用工具和脚本');
  expect(discoverSummary({ query: 'browser' }, t)).toBe('搜索“browser”的工具');
  expect(discoverSummary({ namespace: 'browser' }, t)).toBe('browser 中的工具');
  expect(execSummary({}, t)).toBe('脚本');
  const code = 'return "English code";';
  expect(execSummary({ code }, t)).toBe(code);
  const { props } = toolMessagePropsFixture({
    toolName: 'exec',
    args: { code },
    result: {
      content: [text('English output')],
      details: { calls: [{ name: 'browser.read', args: {}, ok: true, ms: 1 }] },
    },
  });
  const html = renderToStaticMarkup(createElement(ExecToolCard, { ...props, defaultExpanded: true }));
  expect(html).toContain('代码');
  expect(html).toContain('返回值');
  expect(html).toContain('1 次调用');
  expect(html).toContain('English code');
  expect(html).toContain('English output');
  expect(html).toContain('browser.read');
});

describe('exec card view', () => {
  it('summarises a script by its first line, without the comment marker', () => {
    expect(execSummary({ code: '\n  // Check the form\nawait browser.launch();' })).toBe('Check the form');
    expect(execSummary({ code: 'return 1;' })).toBe('return 1;');
    expect(execSummary({ code: '   \n' })).toBe('Script');
    expect(execSummary({})).toBe('Script');
    expect(execSummary({ code: 'x'.repeat(300) })).toHaveLength(120);
  });

  it('names a run_script call by the file it reruns', () => {
    expect(execSummary({ path: '/tmp/po/sessions/s1/codemode/exec-7.ts' })).toBe('Run exec-7.ts');
    expect(execSummary({ path: 'session:exec-7' })).toBe('Run session:exec-7');
    expect(execSummary({ path: '  ' })).toBe('Script');
  });

  it('reads the saved script from structured details before the footer text', () => {
    const view = execResultView({
      content: [text('done'), text('Saved as session:exec-1 (/old/exec-1.ts)')],
      details: { script: { specifier: 'session:exec-7', path: '/tmp/exec-7.ts' } },
    });
    expect(view.saved).toEqual({ id: 'session:exec-7', path: '/tmp/exec-7.ts' });
    expect(view.lines).toEqual(['done']);
    expect(
      execResultView({ content: [text('Saved as session:exec-1 (/old/exec-1.ts)')], details: undefined }).saved,
    ).toEqual({
      id: 'session:exec-1',
      path: '/old/exec-1.ts',
    });
  });

  it('keeps well-formed nested calls and skips the rest', () => {
    const calls = execCalls({
      calls: [
        { name: 'browser.click', args: { role: 'button' }, ok: true, ms: 12.6, tool: 'browser_click' },
        { name: 'mcp.github.search', ok: false, ms: -5, error: 'boom', result: { content: [text('x')] } },
        { args: {} },
        null,
        'browser.fill',
      ],
    });
    expect(calls).toEqual([
      { name: 'browser.click', args: { role: 'button' }, ok: true, ms: 13, tool: 'browser_click' },
      {
        name: 'mcp.github.search',
        args: {},
        ok: false,
        ms: 0,
        error: 'boom',
        result: { content: [text('x')], details: undefined },
      },
    ]);
    expect(execCalls(undefined)).toEqual([]);
    expect(execCalls({ calls: 'nope' })).toEqual([]);
    expect(execCalls({ calls: Array.from({ length: 80 }, () => ({ name: 'browser.pages' })) })).toHaveLength(50);
    expect(callArgsSummary({})).toBe('');
    expect(callArgsSummary({ q: 'y'.repeat(400) })).toHaveLength(160);
    expect(callArgsSummary({ selector: '#welcome', limit: 3, deep: { a: [1] }, none: undefined })).toBe(
      'selector: #welcome · limit: 3 · deep: {"a":[1]} · none: undefined',
    );
    expect(returnSummary('{\n  "available": true,\n  "services": [\n    "pi"\n  ]\n}')).toBe(
      'available: true · services: ["pi"]',
    );
    expect(returnSummary('[\n  1,\n  2\n]')).toBe('[1,2]');
    expect(returnSummary('{}')).toBe('{}');
    expect(returnSummary('one\ntwo')).toBe('one two');
  });

  it('takes the saved-script footer and pictures out of the text, and drops unsafe image types', () => {
    const view = execResultView({
      content: [
        text('{"ok":true}'),
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' },
        text(SAVED),
      ],
      details: undefined,
    });
    expect(view).toEqual({
      lines: ['{"ok":true}'],
      saved: { id: 'session:exec-7', path: '/tmp/s/codemode/exec-7.ts' },
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
    });
    expect(execResultView(null)).toEqual({ lines: [], images: [] });
    // The clipped-console footer becomes a link; the console above it stays.
    expect(
      execResultView({ content: [text('a\nb\nFull console log: /tmp/s/exec-7.log\n')], details: undefined }),
    ).toEqual({ lines: ['a', 'b'], log: '/tmp/s/exec-7.log', images: [] });
    expect(execResultView({ content: [text('a\nb\nFull result: /tmp/s/exec-8.log\n')], details: undefined })).toEqual({
      lines: ['a', 'b'],
      log: '/tmp/s/exec-8.log',
      images: [],
    });
  });

  it('says what discover was asked for', () => {
    expect(discoverSummary({ namespace: 'browser' })).toBe('Tools in browser');
    expect(discoverSummary({ query: 'expect' })).toBe('Search tools for "expect"');
    expect(discoverSummary({})).toBe('Available tools and scripts');
  });

  it('reads the outcome from the structured details, stop and timeout first', () => {
    const at = (details: unknown, isError = false, scripts = [] as Parameters<typeof execState>[1]['scripts']) =>
      execState({ content: [], details }, { running: false, isError, ...(scripts ? { scripts } : {}) });
    const aborted = { failure: { kind: 'aborted', reason: 'AbortError' }, approvals: [{ name: 'x' }] };
    expect(at(aborted, true)).toMatchObject({ tone: 'neutral', badge: 'Stopped', stopped: true });
    expect(at({ failure: { kind: 'timeout', reason: 'TimeoutError' } }, true)).toMatchObject({
      tone: 'error',
      badge: 'Timed out',
    });
    // A failure wins over an approval, which stays as a note.
    const failedAsk = at({ approvals: [{ name: 'fs.write' }] }, true);
    expect(failedAsk.tone).toBe('error');
    expect(failedAsk.notes).toEqual([{ tone: 'accent', text: 'Approval requested: fs.write (see Activity)' }]);
    expect(at({ approvals: [{ name: 'fs.write' }] })).toMatchObject({ tone: 'accent', badge: 'Sent for approval' });
    const live = { id: 'b1', label: '// Crawl', startedAt: '2026-01-01T00:00:00Z', status: 'running' as const };
    expect(at({ id: 'b1' }, false, [live])).toMatchObject({ tone: 'running', badge: 'In background' });
    expect(at({ id: 'b1' }, false, [{ ...live, status: 'reporting' }]).badge).toBe('Wrapping up…');
    expect(at({ id: 'b1' })).toMatchObject({ tone: 'info', badge: 'Moved to background', detached: { id: 'b1' } });
    expect(at({ rejections: [{ operation: 'fs.rm', ran: false }] })).toMatchObject({
      tone: 'info',
      badge: 'Call blocked',
      notes: [{ tone: 'info', text: 'Blocked (nothing ran): fs.rm' }],
    });
    expect(at({ rejections: [{ operation: 'fs.rm', ran: true }] })).toMatchObject({
      tone: 'error',
      badge: 'Review failed',
    });
    expect(at({})).toEqual({ tone: 'ok', notes: [] });
    expect(execState(null, { running: true, isError: false }).tone).toBe('running');
  });

  it('names a failure by its reason line, else the first line', () => {
    const failed = (body: string, details?: unknown) => execErrorLine({ content: [text(body)], details });
    expect(failed('log line\nTimeoutError: too slow', { failure: { reason: 'TimeoutError' } })).toBe(
      'TimeoutError: too slow',
    );
    expect(failed('\nboom\nstack')).toBe('boom');
  });
});

describe('exec and discover cards', () => {
  const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>, toolName = 'exec') =>
    toolMessagePropsFixture({ toolName, ...overrides }).props;
  const code = '// Open the form\nawait browser.launch({ url: "http://localhost:3000" });';
  const result = {
    content: [text('{"passed":true}'), text(SAVED)],
    details: { calls: [{ name: 'browser.launch', ms: 9 }] },
  };

  it('shows the call tree while folded, and keeps the code until opened', () => {
    const html = renderToStaticMarkup(createElement(ExecToolCard, props({ args: { code }, result })));
    expect(html).toContain('Open the form');
    expect(html).toContain('1 call');
    expect(html).not.toContain('failed');
    expect(html).toContain('aria-label="expand"');
    expect(html).toContain('aria-label="Script calls"');
    expect(html).toContain('browser.launch');
    expect(html).toContain('Returned');
    expect(html).not.toContain('browser.launch(');
  });

  it('hides the tree while running, and counts failed calls in the header', () => {
    const running = renderToStaticMarkup(createElement(ExecToolCard, props({ args: { code }, running: true })));
    expect(running).not.toContain('Script calls');
    const oneFailed = {
      content: [text('done')],
      details: {
        calls: [
          { name: 'browser.click', ms: 2 },
          { name: 'browser.expect', ok: false, ms: 5, error: 'Timeout' },
        ],
      },
    };
    const html = renderToStaticMarkup(createElement(ExecToolCard, props({ args: { code }, result: oneFailed })));
    expect(html).toContain('2 calls');
    expect(html).toContain('1 failed');
    expect(html).toContain('Timeout');
    // The failed call says why while folded.
    expect(html).toContain('data-testid="exec-call-error"');
  });

  it('titles a run_script card by its tool and links the saved file once opened', () => {
    const rerun = {
      content: [text('{"passed":true}'), text('Saved as session:exec-7 (/tmp/po/codemode/exec-7.ts)')],
      details: { script: { specifier: 'session:exec-7', path: '/tmp/po/codemode/exec-7.ts' } },
    };
    const folded = renderToStaticMarkup(
      createElement(ExecToolCard, props({ args: { path: '/tmp/po/codemode/exec-7.ts' }, result: rerun }, 'run_script')),
    );
    expect(folded).toContain('data-testid="tool-call-run_script"');
    expect(folded).toContain('Run exec-7.ts');
    expect(folded).toContain('aria-label="expand"');
    expect(folded).not.toContain('exec-saved-path');
    const opened = renderToStaticMarkup(
      createElement(ExecToolCard, {
        ...props({ args: { path: 'session:exec-7' }, result: rerun }, 'run_script'),
        defaultExpanded: true,
      }),
    );
    expect(opened).toContain('data-testid="exec-saved-path"');
    expect(opened).toContain('Saved as session:exec-7');
    expect(opened).not.toContain('Code');
  });

  it('shows the code, the calls and the result once opened, and a failure in red', () => {
    const open = renderToStaticMarkup(
      createElement(ExecToolCard, { ...props({ args: { code }, result }), defaultExpanded: true }),
    );
    expect(open).toContain('browser.launch(');
    expect(open).toContain('Code');
    expect(open).toContain('Returned');
    expect(open).toContain('session:exec-7');
    const failed = renderToStaticMarkup(
      createElement(ExecToolCard, {
        ...props({
          args: { code },
          isError: true,
          result: { content: [text('TimeoutError: too slow')], details: undefined },
        }),
        defaultExpanded: true,
      }),
    );
    expect(failed).toContain('Error');
    expect(failed).toContain('text-po-red');
    // The outcome leads; the code sits below it.
    expect(open.indexOf('Returned')).toBeLessThan(open.indexOf('browser.launch('));
  });

  it('says where a background script is, never its id, with a Stop while it runs', () => {
    const detached = { content: [text('{"id":"b-123"}')], details: { id: 'b-123' } };
    const html = renderToStaticMarkup(createElement(ExecToolCard, props({ args: { code }, result: detached })));
    expect(html).toContain('Moved to background');
    expect(html).toContain('data-testid="exec-detached"');
    expect(html).not.toContain('b-123');
    expect(html).not.toContain('Completed');
    expect(html).not.toContain('data-testid="exec-stop"');
  });

  it('keeps blocked calls and approvals visible while folded, and links the full log', () => {
    const result = {
      content: [text('done\nFull console log: /tmp/s/exec-7.log')],
      details: { approvals: [{ name: 'fs.write' }], rejections: [{ operation: 'fs.rm', ran: false }] },
    };
    const html = renderToStaticMarkup(createElement(ExecToolCard, props({ args: { code }, result })));
    expect(html).toContain('Sent for approval');
    expect(html).toContain('Approval requested: fs.write (see Activity)');
    expect(html).toContain('Blocked (nothing ran): fs.rm');
    expect(html).toContain('data-testid="exec-log-path"');
    expect(html).not.toContain('Full console log:');
  });

  it('keeps failed output and nested error-only calls in closed disclosures, with images visible', () => {
    const failure = {
      content: [
        text('# Error details\n' + 'Long failure\n'.repeat(100)),
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
      details: { calls: [{ name: 'design.componentVisual', ok: false, ms: 5, error: 'Nested failure' }] },
    };
    const html = renderToStaticMarkup(
      createElement(ExecToolCard, props({ args: { code }, result: failure, isError: true })),
    );
    expect(html).toContain('Failed');
    expect(html).toContain('1 failed');
    expect(html).not.toMatch(/<details[^>]*\bopen(?:=|\s|>)/u);
    expect(html).toMatch(/<details[^>]*>[^]*?design\.componentVisual[^]*?Nested failure[^]*?<\/details>/u);
    expect(html).toMatch(/<details[^>]*>[^]*?data-testid="tool-output"[^]*?Long failure[^]*?<\/details>/u);
    expect(html).not.toContain('data-testid="tool-output-document"');
    expect(html).toContain('data-testid="tool-output-image"');
  });

  it('draws the owning tool card for a nested call that has one, and a row for the rest', () => {
    const renderTool: RenderNestedTool = ({ toolName }) => createElement('div', { 'data-testid': 'nested' }, toolName);
    const nested = {
      content: [text('ok')],
      details: {
        calls: [
          { name: 'mcp.github.search', tool: 'github_search', ms: 1 },
          { name: 'browser.click', ms: 2 },
        ],
      },
    };
    const html = renderToStaticMarkup(
      createElement(ExecToolCard, { ...props({ args: { code }, result: nested }), defaultExpanded: true, renderTool }),
    );
    expect(html).toContain('data-testid="nested">github_search');
    expect(html).not.toContain('mcp.github.search');
    expect(html).toContain('browser.click');
  });

  it('folds each nested call to its args and output, but never its pictures or documents', () => {
    const PNG = 'iVBORw0KGgo=';
    const renderTool: RenderNestedTool = () => createElement('div', { 'data-testid': 'nested' });
    const visuals = {
      content: [text('done')],
      details: {
        calls: [
          { name: 'shell.run', args: { command: 'ls' }, ms: 1, result: { content: [text('a.txt')] } },
          { name: 'llm.text', ms: 2, result: { content: [text('```mermaid\nflowchart LR\n  A --> B\n```')] } },
          { name: 'browser.shot', ms: 3, result: { content: [{ type: 'image', data: PNG, mimeType: 'image/png' }] } },
          {
            name: 'mcp.figma.export',
            tool: 'figma_export',
            ms: 4,
            result: { content: [{ type: 'image', data: PNG, mimeType: 'image/png' }] },
          },
        ],
      },
    };
    const html = renderToStaticMarkup(
      createElement(ExecToolCard, { ...props({ args: { code }, result: visuals }), renderTool }),
    );
    // Text sits in a closed details; the diagram and both pictures render outside it.
    expect(html).toMatch(/<details class="group text-sm"><summary[^]*?shell\.run[^]*?a\.txt[^]*?<\/details>/u);
    expect(html).toContain('data-testid="tool-output-document"');
    expect(html.match(/data-testid="tool-output-image"/gu)).toHaveLength(2);
    const normalized = execToolOutputs(props({ args: { code }, result: visuals }));
    expect(normalized.map(({ id }) => id)).toEqual(['call:2:image:0', 'call:3:image:0']);
    // A call another tool owns is collected by that tool instead, so its App reaches the outputs view once.
    const owned = execToolOutputs({
      ...props({ args: { code }, result: visuals }),
      toolOutputs: (call) =>
        call.toolName === 'figma_export' ? [{ id: 'app', title: 'figma App', content: null }] : [],
    });
    expect(owned.map(({ id }) => id)).toEqual(['call:2:image:0', 'call:3:app']);
    const details = renderToStaticMarkup(
      createElement(ExecToolCard, { ...props({ args: { code }, result: visuals }), suppressOutputs: true }),
    );
    // The gallery never shows printed text, so the details must keep it.
    expect(details).toContain('data-testid="tool-output-document"');
    expect(details).not.toContain('data-testid="tool-output-image"');
    expect(details).toContain('shell.run');
    expect(readsAsDocument('# Report\n- one')).toBe(true);
    expect(readsAsDocument('{"a":"# not a heading"}')).toBe(false);
    // An id printed above a record labels data; it does not make a document.
    expect(readsAsDocument('## mx84qip4-LYiQ\n{\n  "version": 1\n}')).toBe(false);
    expect(readsAsDocument('## Report')).toBe(true);
    const printed = execToolOutputs(
      props({ args: { code }, result: { content: [text('# Report\n- one')], details: null } }),
    );
    expect(printed).toEqual([]);
  });

  it('classifies hashline, JSON, markdown, multi-line code, and plain exec outputs', () => {
    expect(execOutputFormat('@file src/a.ts#12345678\n1#abc|const x = 1;')).toBe('hashline');
    expect(execOutputFormat('>> 12#abc|export const x = 1;')).toBe('hashline');
    expect(execOutputFormat('{\n  "lintStatus": { "queued": 0 }\n}')).toBe('json');
    expect(execOutputFormat('[{"id": 1}]')).toBe('json');
    expect(execOutputFormat('## Summary\n\n- Item 1\n- Item 2')).toBe('markdown');
    expect(execOutputFormat('- First item\n- Second item')).toBe('markdown');
    expect(execOutputFormat('See [docs](https://example.com) and **details**.')).toBe('markdown');
    expect(execOutputFormat('line 1\nline 2\nline 3')).toBe('code');
    expect(execOutputFormat('ok')).toBe('plain');
  });
  it('folds discover too, and shows declarations as code once opened', () => {
    const discover = props({ args: { namespace: 'browser' }, output: 'declare const browser: {};' }, 'discover');
    const folded = renderToStaticMarkup(createElement(DiscoverToolCard, discover));
    expect(folded).toContain('browser');
    expect(folded).not.toContain('declare const');
    const open = renderToStaticMarkup(createElement(DiscoverToolCard, { ...discover, defaultExpanded: true }));
    expect(open).toContain('data-slot="code-block"');
  });

  it('lifts the guide, owner and related lines out of the declarations into labelled facts', () => {
    const output =
      'Guide: codemode-how-to-browse (skills.load)\nOwner: po-browse\nRelated: brain.related("browser")\ndeclare const browser: {};';
    expect(discoverView(output)).toEqual({
      hints: [
        { label: 'Guide', value: 'codemode-how-to-browse (skills.load)' },
        { label: 'Owner', value: 'po-browse' },
        { label: 'Related', value: 'brain.related("browser")' },
      ],
      body: 'declare const browser: {};',
    });
    const open = renderToStaticMarkup(
      createElement(DiscoverToolCard, {
        ...props({ args: { namespace: 'browser' }, output }, 'discover'),
        defaultExpanded: true,
      }),
    );
    expect(open).toContain('data-testid="discover-hints"');
    expect(open).toContain('<dt class="font-semibold text-po-dim">Owner</dt>');
  });

  it('names the script exec_cancel stopped and where the stop landed, never the whole id', () => {
    const id = 'a1b2c3d4-0000-4000-8000-123456789abc';
    const result = (status: string) => ({ content: [text(JSON.stringify({ id, status }))], details: null });
    const scripts = [
      { id, label: '// Watch the build\nawait 1;', status: 'running' as const, startedAt: '2026-01-01T00:00:00Z' },
    ] as unknown as Parameters<typeof execCancelView>[2]['scripts'];
    expect(execCancelView({ id }, result('stopping'), { running: false, isError: false, scripts })).toEqual({
      tone: 'ok',
      badge: 'Stop requested',
      summary: 'Stop Watch the build',
    });
    expect(
      execCancelView({ id, reason: ' wrong page ' }, result('finished'), { running: false, isError: false }),
    ).toEqual({
      tone: 'neutral',
      badge: 'Not running',
      summary: 'Stop script a1b2c3d4…',
      reason: 'wrong page',
    });
    expect(execCancelView({ id }, null, { running: true, isError: false }).badge).toBe('Stopping…');
    expect(execCancelView({ id }, result('x'), { running: false, isError: true })).toMatchObject({
      tone: 'error',
      badge: 'Failed',
    });
    const html = renderToStaticMarkup(
      createElement(ExecCancelToolCard, props({ args: { id }, result: result('stopping') }, 'exec_cancel')),
    );
    expect(html).toContain('Stop requested');
    expect(html).not.toContain(id);
  });
});

describe('exec activity', () => {
  const call = (name: string, extra: Record<string, unknown>) => ({ name, args: { a: 1 }, ok: true, ms: 1, ...extra });
  const result = (calls: unknown[]) => ({ content: [], details: { calls } });

  it('asks each owning tool, in recorded order, and skips calls with no owner', () => {
    const seen: string[] = [];
    const lines = execActivity({
      result: result([
        call('network.send', { tool: 'network.send' }),
        call('fs.read', {}),
        call('memory.write', { tool: 'memory.write', ok: false, error: 'no' }),
      ]),
      toolActivity: ({ toolName, isError }) => {
        seen.push(`${toolName}:${String(isError)}`);
        return [`line ${toolName}`];
      },
    });
    expect(seen).toEqual(['network.send:false', 'memory.write:true']);
    expect(lines).toEqual(['line network.send', 'line memory.write']);
  });

  it('shows nothing without a resolver, as a nested card does', () => {
    expect(execActivity({ result: result([call('x', { tool: 'x' })]), toolActivity: undefined })).toEqual([]);
  });
});

describe('background scripts dock', () => {
  it('names each script as its exec card does, says when it is wrapping up, and offers Stop only while it runs', () => {
    const sessionId = 'dock-test';
    backgroundScripts.update(sessionId, () => ({
      scripts: [
        { id: 'a', label: '// Watch the build\nawait 1;', startedAt: new Date().toISOString(), status: 'running' },
        { id: 'b', label: 'return 1', startedAt: new Date().toISOString(), status: 'reporting' },
      ],
      stopRequested: [],
    }));
    const html = renderToStaticMarkup(createElement(BackgroundScriptsSection, slotPropsFixture({ sessionId }).props));
    expect(html).toContain('Watch the build');
    expect(html).toContain('Wrapping up…');
    expect(html).toContain('data-testid="activity-background-script-stop-a"');
    expect(html).not.toContain('activity-background-script-stop-b');
  });
});

it('sends one stop until the background-script feed acknowledges it', () => {
  const frames: unknown[] = [];
  const send = (_sessionId: string, frame: unknown) => frames.push(frame);
  requestScriptStop(send, 'script-stop-lock', 'script-a');
  requestScriptStop(send, 'script-stop-lock', 'script-a');
  expect(frames).toHaveLength(1);
  backgroundScripts.drop('script-stop-lock');
});
