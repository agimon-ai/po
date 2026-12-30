import { readPackageResource } from '@agimon-ai/po-host-node/packageResource';
import { describe, expect, it } from 'vitest';

import { voiceReplyGuidance } from '../src/services/voiceServer/prompt';

describe('Voice prompt resource', () => {
  it('keeps automatic replies separate from capture and Live, and clears guidance when off', () => {
    const replies = voiceReplyGuidance('replies');
    expect(replies).toContain('Po speaks your final answer automatically, including replies to typed messages');
    expect(replies).toContain('Lead with the answer in natural sentences');
    expect(replies).toContain('important warnings, decisions and next steps');
    expect(replies).toContain('Keep code, paths and lengthy evidence in the written reply');
    expect(replies).toContain('Don’t assume the microphone is on or repeat the answer through `narrate`');
    const daily = voiceReplyGuidance('legacy');
    expect(daily).toContain('Daily Work: Use `narrate`');
    expect(daily).toContain('before asking for feedback or a decision');
    expect(daily).toContain('at most 35 words');
    expect(daily).toContain('only for meaningful milestones');
    expect(daily).toContain('after all work');
    expect(voiceReplyGuidance('live')).toContain('Do not call `narrate`');
    // Fast already talks while it acts, so the main agent does not narrate as well.
    expect(voiceReplyGuidance('live')).toContain('voice.say');
    expect(voiceReplyGuidance('live', true)).not.toContain('voice.say');
    expect(voiceReplyGuidance(undefined)).toBe('');
  });
  // Source and compiled resolution, and the empty-string degrade, are the shared
  // reader's contract, covered by po-core's packageResource test. What is local
  // is that this package ships the skill the Voice resource names.
  it('reads the packaged Voice skill from the package resource tree', async () => {
    const prompt = await readPackageResource(import.meta.url, 'src/prompts/po-use-voice/SKILL.md');

    expect(prompt).toMatch(/^---\nname: po-use-voice$/mu);
    expect(prompt).toContain('# Use Po Pi Voice');
    const help = await readPackageResource(import.meta.url, 'src/prompts/help-how-to-voice/SKILL.md');
    for (const guide of [prompt, help]) {
      expect(guide).toContain('voice_status({})');
      expect(guide).toContain('targetDeviceId');
      expect(guide).toContain('lookupReceipt');
    }
    expect(prompt).toContain('Spoken replies (output only) keep the full written answer');
    expect(prompt).toContain('Only during Daily Work autonomous capture');
    expect(prompt).toContain('do not call `narrate` for Live responses');
  });
});
