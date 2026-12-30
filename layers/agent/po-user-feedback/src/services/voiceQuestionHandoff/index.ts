import type { ModeCatalogService } from '@agimon-ai/po-mode';
import { createNarrationRequest, type PoNarrationService } from '@agimon-ai/po-session/narration';

import type { QuestionParams } from '../../schemas/questionnaire';
import type { QuestionnaireResult, ToolTextResult } from '../../types/questionnaire';
import { isAutonomousVoiceRecord } from '../autonomousVoiceMode';
import { buildVoiceQuestionNarration } from '../voiceQuestionNarration';

export const VOICE_WAIT_MESSAGE =
  "The questions were spoken through autonomous voice. Stop now and wait for the user's next message; it will arrive as an ordinary user message.";

export function formatVoiceQuestionPrompt(params: QuestionParams): string {
  const numberQuestions = params.questions.length > 1;
  return params.questions
    .map((question, questionIndex) => {
      const heading = `${numberQuestions ? `${questionIndex + 1}. ` : ''}${question.question}${question.multiSelect ? ' (Select all that apply.)' : ''}`;
      const options = question.options.map((option, optionIndex) => `  ${optionIndex + 1}. ${option.label}`);
      return [heading, ...options, '  Type something.'].join('\n');
    })
    .join('\n\n');
}

export class VoiceQuestionHandoff {
  constructor(
    private readonly modes: Pick<ModeCatalogService, 'list'>,
    private readonly narration: Pick<PoNarrationService, 'request'>,
    private readonly buildNarration: (params: QuestionParams) => string = buildVoiceQuestionNarration,
  ) {}

  async handoff(params: QuestionParams): Promise<QuestionnaireResult | undefined> {
    if (!this.modes.list().some((record) => isAutonomousVoiceRecord(record))) return undefined;
    const narration = createNarrationRequest(this.buildNarration(params));
    if (!narration) return undefined;
    await this.narration.request(narration);
    return {
      answers: [],
      cancelled: false,
      delivery: 'voice',
      awaitingResponse: true,
      voicePrompt: formatVoiceQuestionPrompt(params),
    };
  }
}

/** Create a handoff from services whose lifecycle is owned by a Effect injection. */
export function createVoiceQuestionHandoff(
  modes: Pick<ModeCatalogService, 'list'>,
  narration: Pick<PoNarrationService, 'request'>,
): VoiceQuestionHandoff {
  return new VoiceQuestionHandoff(modes, narration);
}

export function buildVoiceToolResult(details: QuestionnaireResult): ToolTextResult {
  const prompt = details.voicePrompt?.trim();
  return {
    content: [{ type: 'text', text: prompt ? `${prompt}\n\n${VOICE_WAIT_MESSAGE}` : VOICE_WAIT_MESSAGE }],
    details,
    terminate: true,
  };
}
