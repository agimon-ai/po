import type { ModeActivation, ModeRecord } from '@agimon-ai/po-mode';
import { PO_VOICE_AUTO_MODE_ID, PO_VOICE_SOURCE } from '@agimon-ai/po-voice/voiceTools';
import { describe, expect, it } from 'vitest';

import { isAutonomousVoiceActive, isAutonomousVoiceRecord } from '../../src/services/autonomousVoiceMode';

function record(
  activation: ModeActivation = 'active',
  source = PO_VOICE_SOURCE,
  id = PO_VOICE_AUTO_MODE_ID,
): ModeRecord {
  return {
    descriptor: { source, id, label: 'VOICE', description: 'Voice mode', order: 30, actions: [] },
    state: { activation, condition: 'ready', actions: [] },
    ownerGeneration: 'owner-1',
    registrationId: 'registration-1',
    stateRevision: 1,
  };
}

describe('autonomous voice mode detection', () => {
  it('matches the voice package autonomous mode while it is active', () => {
    expect(isAutonomousVoiceRecord(record())).toBe(true);
  });

  it('rejects transitional activations', () => {
    for (const activation of ['activating', 'deactivating', 'inactive'] as const) {
      expect(isAutonomousVoiceRecord(record(activation))).toBe(false);
    }
  });

  it('requires both the exact source and the voice-auto mode id', () => {
    expect(isAutonomousVoiceRecord(record('active', '@example/not-voice'))).toBe(false);
    expect(isAutonomousVoiceRecord(record('active', PO_VOICE_SOURCE, 'other-mode'))).toBe(false);
  });

  it('scans a catalog listing', () => {
    expect(isAutonomousVoiceActive([record('inactive'), record('active')])).toBe(true);
    expect(isAutonomousVoiceActive([record('inactive')])).toBe(false);
    expect(isAutonomousVoiceActive([])).toBe(false);
  });
});
