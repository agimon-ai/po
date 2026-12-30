import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import {
  driveChannel,
  renderPlugin,
  slotPropsFixture,
  toolMessagePropsFixture,
} from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import {
  computerUse,
  computerUseChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};

afterEach(() => computerUse.reset());

const render = () =>
  renderPlugin(
    webPlugin.fills!.find((fill) => fill.id === 'computer-use')!.component!,
    slotPropsFixture({ sessionId: 's1' }).props,
  );

describe('computer-use panel', () => {
  it('shows nothing for an idle session and offers no setup controls', () => {
    driveChannel(computerUseChannel, 's1', {
      state: { sessionId: 's1', revision: 1, wake: 1, phase: 'inactive' },
      targets: [{ windowId: 'w1', applicationName: 'Fixture' }],
    });
    const rendered = render();
    expect(rendered.error).toBeUndefined();
    for (const gone of ['Request activation', 'Whole desktop', 'Fixture', 'For how long', 'Refresh targets']) {
      expect(rendered.html).not.toContain(gone);
    }
  });

  it('shows a genuine failure', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'failed',
        failure: { code: 'x', message: 'Capture failed.' },
      },
      targets: [],
    });
    const html = render().html;
    expect(html).toContain('Computer control could not continue.');
    expect(html).not.toContain('Capture failed.');
    expect(html).toContain('To try again, ask Po to request control again.');
  });

  it('renders pending activation, then shows a finished recording without promising storage', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'awaiting_confirmation',
        target: { applicationName: 'Reports', windowTitle: 'Acme' },
        durationMs: 900_000,
      },
      targets: [],
    });
    const pendingHtml = render().html;
    expect(pendingHtml).toContain('Approved. Waiting for Po Desktop to start.');
    expect(pendingHtml).toContain('Po will control Reports: Acme for 15 minutes.');
    expect(pendingHtml).toContain('>Cancel<');

    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 3,
        wake: 3,
        phase: 'inactive',
        artifact: {
          artifactId: 'artifact-1',
          status: 'ready',
          actionCount: 4,
          sizeBytes: 11,
        },
      },
      targets: [],
    });
    expect(render().html).toContain('Recording finished.');
    expect(render().html).not.toContain('saved to session artifacts');
    expect(render().html).not.toContain('<video');
    expect(render().html).not.toContain('Download recording');
  });

  it('shows a failed recording without exposing private diagnostics or controls', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'inactive',
        artifact: { artifactId: 'a', status: 'failed', failure: { code: 'x', message: 'private' } },
      },
      targets: [],
    });
    const html = render().html;
    expect(html).toContain('The recording is unavailable.');
    expect(html).not.toMatch(/private|Stop computer use|Recording finished/);
  });

  it.each([true, false])('only shows owner controls and private titles to the owner (%s)', (owner) => {
    const latestAction = {
      operation: 'act',
      kind: 'press',
      outcome: 'uncertain',
      timestamp: 1000,
      raw: 'private action',
    };
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 1,
        wake: 1,
        phase: 'paused_takeover',
        epoch: 2,
        requestId: 'r1',
        expiresAt: Date.UTC(2100, 0, 1),
        target: { applicationName: 'Reports', windowTitle: 'private title' },
        live: { cursorSpeed: 'normal', retention: 'record', control: true, latestAction, feed: [latestAction] },
      },
      ...(owner ? { owner: true } : {}),
      targets: [],
    });
    const { html, error } = render();
    expect(error).toBeUndefined();
    expect(html).toContain('Voice cannot resume control.');
    expect(html).toContain('Recent actions');
    expect(html).toContain('Uncertain');
    expect(html).not.toContain('private action');
    expect(html.includes('private title')).toBe(owner);
    expect(html.includes('Cursor speed')).toBe(owner);
    expect(html.includes('>Resume control<')).toBe(owner);
    expect(html).toContain('>Stop<');
  });

  it('words a recording truthfully while a session is still winding down', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 4,
        wake: 4,
        phase: 'stopping',
        artifact: { artifactId: 'artifact-1', status: 'ready', actionCount: 4, sizeBytes: 11 },
      },
      targets: [],
    });
    const html = render().html;
    expect(html).toContain('Recording finished.');
    expect(html).not.toContain('saved to session artifacts');
  });

  it('names what Po controls and counts down the grant while active', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'active',
        target: { scope: 'desktop' },
        durationMs: 300_000,
        expiresAt: Date.now() + 150_000,
      },
      targets: [],
    });
    const html = render().html;
    expect(html).toContain('Po is controlling your whole desktop');
    expect(html).toMatch(/2:(29|30) left/);
    expect(html).toMatch(/width:(49\.\d+|50)%/);
    expect(html).toContain('Stop computer use');
    expect(html).not.toContain('Cmd+Shift+Esc');
    expect(html).not.toContain('<header');
    expect(html).not.toContain('<select');
  });

  it('never says controlling when the person allowed seeing only', () => {
    const show = (access: ('see' | 'control' | 'record')[]) => {
      driveChannel(computerUseChannel, 's1', {
        state: { sessionId: 's1', revision: 5, wake: 5, phase: 'active', access, target: { scope: 'desktop' } },
        targets: [],
      });
      return render().html;
    };
    expect(show(['see'])).toContain('Po can see your whole desktop');
    expect(show(['see', 'record'])).not.toContain('controlling');
    expect(show(['see', 'control'])).toContain('Po is controlling your whole desktop');
  });

  it('includes the window title when controlling a specific window', () => {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'active',
        target: { applicationName: 'Reports', windowTitle: 'Q1 Summary' },
        durationMs: 900_000,
        expiresAt: Date.now() + 600_000,
      },
      targets: [],
    });
    expect(render().html).toContain('Po is controlling Reports: Q1 Summary');
  });

  it('registers as a default-off mode and Activity section without a permanent tab', () => {
    expect(webPlugin.tabs).toBeUndefined();
    expect(webPlugin.modes).toEqual([
      expect.objectContaining({
        name: 'computer use',
        modeId: 'computer-use',
        statusKey: 'po-computer-use-mode',
        hideWhenMissing: true,
      }),
    ]);
    // Host-only keys: the computer's own Settings pages, with no workspace copy to lock.
    expect(scopedWebPlugin.workspace?.settingsSections).toBeUndefined();
    expect(webPlugin.settingsSections).toEqual([
      expect.objectContaining({
        id: 'computer-use',
        fields: [
          expect.objectContaining({
            kind: 'toggle',
            keyPath: ['computerUse', 'enabled'],
          }),
        ],
      }),
      expect.objectContaining({ id: 'desktop-environment' }),
    ]);
    expect(webPlugin.activityGroups).toEqual([
      expect.objectContaining({
        name: 'computer-use',
        statusKey: 'po-computer-use',
        hideWhenEmpty: true,
      }),
    ]);
    expect(webPlugin.modes?.[0]?.desktopOnly).not.toBe(true);
    expect(webPlugin.activityGroups?.[0]?.desktopOnly).not.toBe(true);
    expect(webPlugin.fills?.[0]?.component).toBeDefined();
    expect(webPlugin.toolRenderers?.flatMap((renderer) => renderer.tools ?? [])).toEqual([
      'computer_action',
      'computer_exec',
      'computer_state',
      'computer_targets',
      'computer_request',
    ]);
  });
});

it('localizes computer-use controls without changing the grant protocol or application name', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests } = await import('@agimon-ai/po-core/web');
  registerLocaleCatalog('zh-CN', {
    'computerUse.ui.computerUseText': '电脑操作',
    'computerUse.ui.stopComputerUse': '停止电脑操作',
    'computerUse.ui.controlling': 'Po 正在操作{target}',
  });
  setLocale('zh-CN');
  try {
    driveChannel(computerUseChannel, 's1', {
      state: {
        sessionId: 's1',
        revision: 2,
        wake: 2,
        phase: 'active',
        target: { scope: 'window', applicationName: 'Raw application' },
      },
      targets: [],
    });
    const rendered = render();
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('停止电脑操作');
    expect(rendered.html).toContain('Po 正在操作Raw application');
    expect(computerUse.select(computerUse.store.state, 's1').state.phase).toBe('active');
  } finally {
    resetLocaleForTests();
  }
});

it('renders person-facing tool card titles without the authorized window subtitle', () => {
  const actionRenderer = webPlugin.toolRenderers?.find((r) => r.tools?.includes('computer_action'))?.message;
  const stateRenderer = webPlugin.toolRenderers?.find((r) => r.tools?.includes('computer_state'))?.message;
  expect(actionRenderer).toBeDefined();
  expect(stateRenderer).toBeDefined();

  const action = renderPlugin(
    actionRenderer!,
    toolMessagePropsFixture({
      toolName: 'computer_action',
      args: { kind: 'press', elementRef: 'button-1' },
      result: { content: [{ type: 'text', text: JSON.stringify({ applied: true }) }], details: null },
    }).props,
  );
  expect(action.error).toBeUndefined();
  expect(action.html).toContain('Computer action');
  expect(action.html).toContain('data-testid="tool-call-computer_action"');
  expect(action.html).toContain('Action completed.');

  for (const [toolName, title] of [
    ['computer_state', 'Inspect approved target'],
    ['computer_targets', 'List windows'],
    ['computer_request', 'Request control'],
  ] as const) {
    const state = renderPlugin(
      stateRenderer!,
      toolMessagePropsFixture({
        toolName,
        args: {},
        result: { content: [{ type: 'text', text: 'ok' }], details: null },
      }).props,
    );
    expect(state.error).toBeUndefined();
    expect(state.html).toContain(title);
    expect(state.html).toContain(`data-testid="tool-call-${toolName}"`);
    expect(state.html).not.toContain('authorized window');
  }
});
