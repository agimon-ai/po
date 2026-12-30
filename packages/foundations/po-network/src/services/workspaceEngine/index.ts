import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { formatGroupLabel, STOP_LEVEL } from '../logbook';
import type { NetworkEngine } from './type';

export const WorkspaceEngine = defineServiceContract<NetworkEngine>()('po/network/engine', {
  scope: 'workspace',
  description: 'Classify network delivery lanes and format prompts using caller-supplied group labels.',
});

export const makeWorkspaceEngine = Effect.sync((): NetworkEngine => ({
  route(logbook, lane) {
    if (logbook !== undefined) return logbook === 'blocked' || logbook === STOP_LEVEL ? 'wake' : 'store';
    return lane === 'queue' ? 'digest' : 'prompt';
  },
  taggedPrompt(prompt, groups) {
    const tag = formatGroupLabel(groups);
    return tag === '' ? prompt : tag + ' ' + prompt;
  },
  displayDetails(json, groups) {
    const parsed: unknown = json === undefined ? undefined : JSON.parse(json);
    return groups.length > 0 && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ...parsed, sharedGroups: [...groups] }
      : parsed;
  },
}));
