import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

// Removed public aliases and moved owner subpaths; keep them unpublished and unimported.
const DEPRECATED = [
  './agentModel',
  './askUser',
  './bundleAssetPolicy',
  './bundlePublication',
  './bundlePublicationWorker',
  './childProcess',
  './contextDetail',
  './contextDetailStore',
  './delegation',
  './executionBudget',
  './headlessServer',
  './historyOwnership',
  './inputTemplate',
  './json',
  './kernel',
  './logSinkTelemetry',
  './machineApi',
  './main',
  './mcp',
  './moduleResolution',
  './narration',
  './nodeHost',
  './profile-sync',
  './readiness',
  './remoteContract',
  './runtimeJson',
  './runtimeLogSinkTelemetry',
  './runtimePackages',
  './runtimeToolNames',
  './runtimeTransition',
  './tokenCount',
  './tokenEstimate',
  './toolNames',
  './toolOverrides',
  './transition',
  './transitionClassifier',
  './transitionCoordinator',
  './typesContextApi',
  './webCompositions',
  './webTesting',
];

const RETIRED_ROOT_EXPORTS = [
  'AskUserBlockedEventSchema',
  'AskUserPromptEventSchema',
  'AskUserPromptOptionSchema',
  'AskUserPromptQuestionSchema',
  'PO_ASK_USER_BLOCKED_EVENT',
  'PO_ASK_USER_PROMPT_EVENT',
  'SESSION_BOT_CHANGED_FRAME',
];

describe('po-core deprecated exports', () => {
  it('publishes no removed alias and no workspace code imports one', async () => {
    const manifest = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    expect(DEPRECATED.filter((key) => key in manifest.exports)).toEqual([]);
    const pattern = `@agimon-ai/po-core/(${DEPRECATED.map((key) => key.slice(2)).join('|')})['"]`;
    let callers = '';
    try {
      callers = execFileSync(
        'git',
        [
          'grep',
          '-l',
          '-E',
          pattern,
          '--',
          ':!**/dist/**',
          ':!**/CHANGELOG.md',
          ':!**/tests/fixtures/export-baseline/**',
        ],
        {
          cwd: path.join(packageDirectory, '../../..'),
          encoding: 'utf8',
        },
      );
    } catch (error) {
      // git grep exits 1 when nothing matches; anything else is a real failure.
      if ((error as { status?: number }).status !== 1) throw error;
    }
    expect(callers.split('\n').filter(Boolean)).toEqual([]);
  });

  it('does not re-export retired symbols from the root barrel', async () => {
    const rootExports = (await import('@agimon-ai/po-core')) as Record<string, unknown>;
    expect(RETIRED_ROOT_EXPORTS.filter((name) => name in rootExports)).toEqual([]);
  });
});
