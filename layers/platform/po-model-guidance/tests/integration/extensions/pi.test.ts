import { beforeEach, describe, expect, it, vi } from 'vitest';

import { modelGuidanceHook } from '../../../src/extensions/workspaces/sessions/(backend)/hook/_lib/beforeAgentStart.server';
import { fixture, mount, trusted } from '../../guidanceFixture';

const files = new Map<string, string>();
const notify = vi.fn();
function registerHandler(cwd = '/workspace') {
  const hook = mount(modelGuidanceHook(fixture(files), '/home', trusted));
  return (event: { systemPrompt: string }, context: { model?: { id: string }; cwd?: string }) =>
    hook.handle(event, { cwd, environment: {}, client: { notify }, ...context } as never);
}
let handler: ReturnType<typeof registerHandler>;
function writeRepositoryGuidance(contents: string) {
  files.set('/workspace/.po/model-guidance.yaml', contents);
}
beforeEach(() => {
  files.clear();
  notify.mockClear();
  handler = registerHandler();
});

describe('before_agent_start', () => {
  it('is inert when no guidance file exists', async () => {
    expect(await handler({ systemPrompt: 'base' }, { model: { id: 'claude-opus-5' } })).toBeUndefined();
  });

  it('is inert when the active model is unknown to the native host', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n');
    expect(await handler({ systemPrompt: 'base' }, {})).toBeUndefined();
  });

  it('applies the built-in GPT-6 Astra preset when no file entry overrides it', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n');
    expect((await handler({ systemPrompt: 'base' }, { model: { id: 'gpt-6-astra' } }))?.systemPrompt).toContain(
      'Continue executing an agreed plan',
    );
  });

  it('does not walk from execution cwd to repository guidance', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n');
    const nested = '/workspace/src';
    expect(await handler({ systemPrompt: 'base' }, { cwd: nested, model: { id: 'claude-opus-5' } })).toBeUndefined();
  });

  it('appends guidance for a matching model id', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n');
    expect(await handler({ systemPrompt: 'base' }, { model: { id: 'claude-opus-5' } })).toEqual({
      systemPrompt: 'base\n\nStay focused.',
    });
  });

  it('re-embeds an earlier contribution rather than replacing it', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n');

    const result = await handler({ systemPrompt: 'EARLIER_CONTRIBUTION' }, { model: { id: 'claude-opus-5' } });

    expect(await handler({ systemPrompt: result!.systemPrompt }, { model: { id: 'claude-opus-5' } })).toBeUndefined();
    expect(result?.systemPrompt).toContain('EARLIER_CONTRIBUTION');
    expect(result?.systemPrompt).toContain('Stay focused.');
  });

  it('follows a mid-session model switch, because the model is read each turn', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Stay focused.\n  gpt-6-astra: Batch tools.\n');

    expect((await handler({ systemPrompt: 'base' }, { model: { id: 'claude-opus-5' } }))?.systemPrompt).toBe(
      'base\n\nStay focused.',
    );
    expect((await handler({ systemPrompt: 'base' }, { model: { id: 'gpt-6-astra' } }))?.systemPrompt).toBe(
      'base\n\nBatch tools.',
    );
  });

  it('picks up an edited guidance file on the next turn without re-registration', async () => {
    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: First.\n');
    expect((await handler({ systemPrompt: 'base' }, { model: { id: 'claude-opus-5' } }))?.systemPrompt).toBe(
      'base\n\nFirst.',
    );

    writeRepositoryGuidance('modelGuidance:\n  claude-opus-5: Second.\n');
    expect((await handler({ systemPrompt: 'base' }, { model: { id: 'claude-opus-5' } }))?.systemPrompt).toBe(
      'base\n\nSecond.',
    );
  });

  it('fails open on malformed YAML without ending the turn', async () => {
    writeRepositoryGuidance('modelGuidance: [');
    expect(await handler({ systemPrompt: 'base' }, { model: { id: 'm' } })).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  });
  it('isolates two live sessions through edits and deletion', async () => {
    const other = registerHandler('/other');
    const event = { systemPrompt: 'base' };
    const context = { model: { id: 'm' } };
    files.set('/other/.po/model-guidance.yaml', 'modelGuidance: {m: other}');
    for (const text of ['A', 'B', 'A']) {
      writeRepositoryGuidance(`modelGuidance: {m: ${text}}`);
      expect((await handler(event, context))?.systemPrompt).toBe(`base\n\n${text}`);
      expect((await other(event, context))?.systemPrompt).toBe('base\n\nother');
    }
    files.delete('/workspace/.po/model-guidance.yaml');
    expect(await handler(event, context)).toBeUndefined();
  });
});
