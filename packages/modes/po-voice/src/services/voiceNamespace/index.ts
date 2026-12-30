import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

export interface VoiceNamespaceDependencies {
  readonly sessionId: string;
  /** Resolves when the person has heard the line, false when it could not be spoken. */
  readonly say: (text: string, signal: AbortSignal) => Promise<boolean>;
}

/** Lets a script talk while it works, as in a demo. Registered only while voice is on. */
export function createVoiceNamespace({ sessionId, say }: VoiceNamespaceDependencies): PoCodemodeNamespace {
  return {
    name: 'voice',
    access: { caller: 'main', effect: 'session' },
    guide: 'po-use-voice',
    summary: 'Say one short line aloud while you work, for a demo or when the person wants to hear each step.',
    declarations: `declare const voice: {
  /** Speaks one short sentence and resolves when the person has heard it. Say the line, then do that step. */
  say(text: string): Promise<{ spoken: boolean }>;
};`,
    bind(run) {
      if (run.sessionId !== sessionId) throw new Error('Voice belongs to another session.');
      return {
        async say(text: unknown) {
          run.signal.throwIfAborted();
          if (typeof text !== 'string' || !text.trim()) throw new TypeError('voice.say expects one sentence.');
          return { spoken: await say(text.trim(), run.signal) };
        },
      };
    },
  };
}
