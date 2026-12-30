import { defineWebPlugin, type ToolPromptDialog } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

import {
  activateWebPluginSession,
  installSessionWebPlugins,
  installWebPlugins,
  resetWebPlugins,
} from '../../src/web/lib/pluginRegistry';
import { initialSessionState, reduceSession, type SessionState, type ToolEntry } from '../../src/web/lib/sessionModel';
import { toolPromptClaim } from '../../src/web/lib/toolPrompt';

function Component(): null {
  return null;
}

const REQUEST = {
  id: 'req-1',
  method: 'select' as const,
  title: 'Which one?',
  message: '',
  options: ['a', 'b'],
  placeholder: '',
  prefill: '',
};

function tool(patch: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 't1',
    toolCallId: 'call-1',
    name: 'ask_user_question',
    args: { questions: [{ question: 'Which one?' }] },
    argSummary: '',
    result: null,
    output: '',
    isError: false,
    running: true,
    ...patch,
  };
}

function state(patch: Partial<SessionState> = {}): SessionState {
  return { ...initialSessionState, dialog: REQUEST, entries: [tool()], ...patch };
}

/** A plugin owning ask_user_question, with the prompt it declares. */
function install(prompt?: { claims?: (dialog: ToolPromptDialog, args: Record<string, unknown>) => boolean }): void {
  installWebPlugins([
    defineWebPlugin({
      id: 'ask-user',
      toolRenderers: [
        {
          tools: ['ask_user_question'],
          message: Component,
          ...(prompt === undefined ? {} : { prompt: { ...prompt, component: Component } }),
        },
      ],
    }),
  ]);
}

afterEach(() => resetWebPlugins());

describe('which running tool owns the open request', () => {
  it('claims it for the running tool whose plugin declared a prompt', () => {
    install({});
    const claim = toolPromptClaim(state(), null);

    expect(claim?.entry?.toolCallId).toBe('call-1');
    expect(claim?.dialog).toEqual(REQUEST);
  });

  it('claims a live tool even when the protocol owns the visible transcript', () => {
    install({});
    const live = reduceSession(
      state({ entries: [] }),
      {
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'ask_user_question',
        args: { questions: [{ question: 'Which one?' }] },
      },
      { transcriptFromProtocol: true },
    );
    const claim = toolPromptClaim(live, null);

    expect(claim?.entry?.toolCallId).toBe('call-1');
    expect(claim?.dialog).toEqual(REQUEST);
  });

  it('claims using the named session and matcher details, not the active composition', () => {
    const prompt = { component: Component };
    installSessionWebPlugins('origin', [
      defineWebPlugin({
        id: 'matched-prompt',
        toolRenderers: [
          {
            tools: [],
            message: Component,
            prompt,
            matches: (_name, statuses, details) => statuses.owner === 'origin' && details === 'owned-result',
          },
        ],
      }),
    ]);
    installSessionWebPlugins('active', []);
    activateWebPluginSession('active');
    const input = state({
      statuses: { owner: 'origin' },
      entries: [tool({ result: { content: [], details: 'owned-result' } })],
    });
    expect(toolPromptClaim(input, null, 'origin')?.prompt).toBe(prompt);
    expect(toolPromptClaim(input, null, 'active')).toBeNull();
    expect(toolPromptClaim(input, REQUEST.id, 'origin')).toBeNull();
    expect(toolPromptClaim(input, null, 'not-installed')).toBeNull();
  });

  it('claims nothing when no request is open', () => {
    install({});
    expect(toolPromptClaim(state({ dialog: null }), null)).toBeNull();
  });

  it('claims nothing when the tool declared no prompt', () => {
    install();
    expect(toolPromptClaim(state(), null)).toBeNull();
  });

  it('claims nothing when no plugin owns the tool at all', () => {
    install({});
    expect(toolPromptClaim(state({ entries: [tool({ name: 'bash' })] }), null)).toBeNull();
  });

  it('claims nothing when the tool has already finished', () => {
    install({});
    expect(toolPromptClaim(state({ entries: [tool({ running: false })] }), null)).toBeNull();
  });

  it('leaves a request another surface already spoke for', () => {
    install({});
    expect(toolPromptClaim(state(), REQUEST.id)).toBeNull();
    // A claim on some other request says nothing about this one.
    expect(toolPromptClaim(state(), 'req-other')).not.toBeNull();
  });

  it('leaves a request the prompt itself refuses', () => {
    install({ claims: (dialog) => dialog.title === 'something else' });
    expect(toolPromptClaim(state(), null)).toBeNull();
  });

  it('hands the request back when a plugin claim throws', () => {
    install({
      claims: () => {
        throw new Error('Broken prompt claim');
      },
    });
    expect(toolPromptClaim(state(), null)).toBeNull();
  });
  it('passes the request and the call to the prompt so it can recognise its own', () => {
    const seen: Array<{ title: string; args: Record<string, unknown> }> = [];
    install({
      claims: (dialog, args) => {
        seen.push({ title: dialog.title, args });
        return true;
      },
    });

    expect(toolPromptClaim(state(), null)).not.toBeNull();
    expect(seen).toEqual([{ title: 'Which one?', args: { questions: [{ question: 'Which one?' }] } }]);
  });

  it('reads the newest running tool, so a later call wins over an earlier one', () => {
    install({ claims: (_dialog, args) => Array.isArray(args.questions) });
    const stale = tool({ id: 't0', toolCallId: 'call-0', args: {} });
    const fresh = tool({ id: 't2', toolCallId: 'call-2' });

    expect(toolPromptClaim(state({ entries: [stale, fresh] }), null)?.entry?.toolCallId).toBe('call-2');
    // The newest one refusing does not hand the request to the older one's
    // prompt: the search keeps going, which is the only way a tool that opened
    // no request stays out of the way.
    expect(toolPromptClaim(state({ entries: [fresh, stale] }), null)?.entry?.toolCallId).toBe('call-2');
  });
});

describe('dialog-owned prompts', () => {
  const approval = {
    id: 'approval-1',
    toolCallId: 'call-9',
    operation: { kind: 'codemode' as const, name: 'outbox.send' },
    requirement: 'ask' as const,
    title: 'Send it?',
    summary: 'To Ann',
  };
  const approvalRequest = { ...REQUEST, options: ['Approve', 'Deny'], approval };

  function installDialogPrompt(claims: (dialog: ToolPromptDialog) => boolean): {
    claims: typeof claims;
    component: typeof Component;
  } {
    const prompt = { claims, component: Component };
    installWebPlugins([
      defineWebPlugin({
        id: 'approval',
        fills: [{ slot: 'dialog-prompt', id: 'approval', data: prompt }],
      }),
      defineWebPlugin({
        id: 'ask-user',
        toolRenderers: [{ tools: ['ask_user_question'], message: Component, prompt: { component: Component } }],
      }),
    ]);
    return prompt;
  }

  it('folds only a valid approval envelope from a select request', () => {
    const frame = {
      type: 'extension_ui_request',
      id: 'req-1',
      method: 'select',
      title: 'Send it?',
      options: ['Approve', 'Deny'],
    };
    expect(reduceSession(initialSessionState, { ...frame, approval }).dialog?.approval).toEqual(approval);
    expect(
      reduceSession(initialSessionState, { ...frame, approval: { ...approval, title: '' } }).dialog?.approval,
    ).toBeUndefined();
    expect(
      reduceSession(initialSessionState, { ...frame, method: 'confirm', approval }).dialog?.approval,
    ).toBeUndefined();
  });

  it('claims an approval without pairing it to a running tool, ahead of any tool prompt', () => {
    const prompt = installDialogPrompt((dialog) => dialog.approval !== undefined);
    const claim = toolPromptClaim(state({ dialog: approvalRequest, entries: [tool()] }), null);
    expect(claim?.prompt).toBe(prompt);
    expect(claim?.entry).toBeUndefined();
    expect(claim?.dialog.approval).toEqual(approval);
    // Parallel calls do not matter: the dialog identifies itself.
    expect(toolPromptClaim(state({ dialog: approvalRequest, entries: [] }), null)?.prompt).toBe(prompt);
  });

  it('never hands an approval to a tool prompt when no dialog prompt takes it', () => {
    installDialogPrompt(() => {
      throw new Error('broken');
    });
    expect(toolPromptClaim(state({ dialog: approvalRequest }), null)).toBeNull();
  });

  it('leaves ordinary questions to the running tool that owns them', () => {
    installDialogPrompt((dialog) => dialog.approval !== undefined);
    expect(toolPromptClaim(state(), null)?.entry?.toolCallId).toBe('call-1');
  });
});
