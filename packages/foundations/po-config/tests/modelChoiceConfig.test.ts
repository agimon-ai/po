import { describe, expect, it } from 'vitest';

import { parsePoConfig, resolveVoiceConfig } from '../src/services/configPolicy';

describe('model choice config validation', () => {
  it.each(['fast', 'standard', 'strong'] as const)(
    'accepts tier name %s for voice.autoCapture.model and notifications.idleCheckModel',
    (tier) => {
      const voice = parsePoConfig(
        `voice:\n  autoCapture:\n    model: ${tier}\n    tts:\n      engine: macos-say\n`,
        'g.yaml',
      );
      expect(voice.voice?.autoCapture?.model).toBe(tier);
      expect(resolveVoiceConfig(voice.voice!).autoCapture?.model).toBe(tier);

      const notif = parsePoConfig(`notifications:\n  idleCheckModel: ${tier}\n`, 'g.yaml');
      expect(notif.notifications?.idleCheckModel).toBe(tier);
    },
  );

  it.each(['gpt-mini', 'ultra', 'FAST', 'openai/', '/gpt-4.1', 'openai/gpt 4.1'])(
    'rejects malformed value %s for voice.autoCapture.model and notifications.idleCheckModel',
    (bad) => {
      expect(() =>
        parsePoConfig(`voice:\n  autoCapture:\n    model: ${bad}\n    tts:\n      engine: macos-say\n`, 'g.yaml'),
      ).toThrow(/provider\/model-id/);
      expect(() => parsePoConfig(`notifications:\n  idleCheckModel: ${bad}\n`, 'g.yaml')).toThrow(/provider\/model-id/);
    },
  );

  it('keeps provider/model-id values working for voice.autoCapture.model and notifications.idleCheckModel', () => {
    const voice = parsePoConfig(
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n',
      'g.yaml',
    );
    expect(voice.voice?.autoCapture?.model).toBe('openai/gpt-4.1');

    const notif = parsePoConfig('notifications:\n  idleCheckModel: anthropic/claude-haiku-4-5\n', 'g.yaml');
    expect(notif.notifications?.idleCheckModel).toBe('anthropic/claude-haiku-4-5');
  });

  it('accepts tier names for autocompact, planning and subagents model keys', () => {
    const parsed = parsePoConfig(
      [
        'modes:',
        '  autocompact:',
        '    model: fast',
        '  planning:',
        '    main:',
        '      model: strong',
        '    subagents:',
        '      model: standard',
        'subagents:',
        '  model: standard',
        '  agents:',
        '    reviewer:',
        '      model: strong',
        '',
      ].join('\n'),
      'g.yaml',
    );
    expect(parsed.modes?.autocompact?.model).toBe('fast');
    expect(parsed.modes?.planning?.main?.model).toBe('strong');
    expect(parsed.modes?.planning?.subagents?.model).toBe('standard');
    expect(parsed.subagents?.model).toBe('standard');
    expect(parsed.subagents?.agents?.reviewer?.model).toBe('strong');
  });
});
