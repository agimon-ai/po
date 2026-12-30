import { useLayoutEffect } from 'react';

import { VOICE_DICTATION_TYPE, type VoiceDictation, type VoiceDictationAck } from '../../../../../types/voiceDictation';
import { warnVoiceFrontend } from './voiceLogger';

function parse(input: unknown): VoiceDictation | null {
  if (!input || typeof input !== 'object') return null;
  const { id, seq, registrationGeneration, text } = input as Partial<VoiceDictation>;
  if (
    typeof id !== 'string' ||
    !id ||
    id.length > 128 ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    typeof registrationGeneration !== 'number' ||
    !Number.isSafeInteger(registrationGeneration) ||
    registrationGeneration < 1 ||
    typeof text !== 'string' ||
    !text.trim()
  )
    return null;
  return { id, seq, registrationGeneration, text };
}

type Acknowledge = (ack: VoiceDictationAck) => Promise<void>;
type Append = (text: string) => void;

function tryAppend(append: Append | undefined, text: string): boolean {
  if (!append) return false;
  try {
    append(text);
    return true;
  } catch {
    // A negative acknowledgement avoids replaying a possibly partial append.
    return false;
  }
}

async function sendAck(acknowledge: Acknowledge, ack: VoiceDictationAck) {
  try {
    await acknowledge(ack);
  } catch {
    // The server expires an ambiguous ack. Never retry against a successor registration.
    warnVoiceFrontend('Voice dictation acknowledgement failed. Delivery will not be retried.');
  }
}

export function createDictationStore() {
  const registrations = new Map<string, { generation: number; seq: number; acknowledge: Acknowledge }>();
  const composers = new Map<string, { append: Append }>();

  function bindVoiceDictation(sessionId: string, generation: number, acknowledge: Acknowledge) {
    const current = registrations.get(sessionId);
    const binding = { generation, acknowledge, seq: current?.generation === generation ? current.seq : 0 };
    registrations.set(sessionId, binding);
    return () => {
      if (registrations.get(sessionId) === binding) registrations.delete(sessionId);
    };
  }

  function mount(sessionId: string, append: Append) {
    const composer = { append };
    composers.set(sessionId, composer);
    return () => {
      if (composers.get(sessionId) === composer) composers.delete(sessionId);
    };
  }

  function useVoiceDictation(sessionId: string | null, append: Append) {
    useLayoutEffect(() => (sessionId ? mount(sessionId, append) : undefined), [sessionId, append]);
  }

  return {
    mount,
    bindVoiceDictation,
    useVoiceDictation,
    voiceDictationChannel: {
      channel: VOICE_DICTATION_TYPE,
      ephemeral: true,
      parse,
      apply(sessionId: string, frame: VoiceDictation) {
        const binding = registrations.get(sessionId);
        const { id, seq, registrationGeneration } = frame;
        if (!binding || binding.generation !== registrationGeneration || seq <= binding.seq) return;
        binding.seq = seq;
        const delivered = tryAppend(composers.get(sessionId)?.append, frame.text);
        void sendAck(binding.acknowledge, { id, registrationGeneration, delivered });
      },
      drop(_sessionId: string) {
        // Each ack removes the channel key. Keep the sequence fence until media disconnects.
      },
    },
  };
}
