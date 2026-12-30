import { splitKnownThinkingSuffix, THINKING_LEVELS } from '@agimon-ai/po-agent/modelFallback';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export interface SummarizationModel {
  model: NonNullable<ExtensionContext['model']>;
  thinkingLevel?: NonNullable<ExtensionContext['thinkingLevel']>;
}

export interface ModelReference {
  provider: string;
  modelId: string;
  thinking?: NonNullable<ExtensionContext['thinkingLevel']>;
}

/** Splits a `provider/model` reference, tolerating the optional thinking suffix. */
export function parseModelReference(reference: string): ModelReference | undefined {
  const { baseModel: identity, thinkingSuffix } = splitKnownThinkingSuffix(reference.trim());
  const thinking = THINKING_LEVELS.find((level) => `:${level}` === thinkingSuffix);
  const separator = identity.indexOf('/');
  if (separator <= 0 || separator >= identity.length - 1) return undefined;
  return {
    provider: identity.slice(0, separator),
    modelId: identity.slice(separator + 1),
    ...(thinking ? { thinking } : {}),
  };
}
