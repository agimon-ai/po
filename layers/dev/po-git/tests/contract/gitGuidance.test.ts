import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import helpHowToGit from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-git.server';
import { RunWorktreeToolSchema } from '../../src/schemas/runWorktreeTool';
import { RUN_WORKTREE_DESCRIPTION } from '../../src/services/runWorktree';

const skillPath = path.resolve(import.meta.dirname, '../../src/prompts/codemode-how-to-git/SKILL.md');

describe('worktree guidance', () => {
  it('documents the rules agents otherwise ask the person about', async () => {
    const skill = await readFile(skillPath, 'utf8');
    for (const rule of [
      'terminal: true, outcome',
      "'blocked'",
      "'failed'",
      'restricted to that default',
      'only in code mode',
      'record.setupStage',
      '`{ force: true }`',
      'removes or forgets something',
      'approval_stale',
      'moves to the background',
      'merge_conflict',
      'New Session dialog',
    ])
      expect(skill).toContain(rule);
    expect(skill).not.toContain('~/.po');
  });

  it('keeps the tool text in step with the code', () => {
    expect(RUN_WORKTREE_DESCRIPTION).not.toContain('~/.po');
    expect(RUN_WORKTREE_DESCRIPTION).toContain("only when 'force' is true");
    expect(RUN_WORKTREE_DESCRIPTION).toContain('only when the plan removes or forgets something');
    expect((RunWorktreeToolSchema.properties.baseRef as { description?: string }).description).toContain(
      'upstream, then the remote default branch, then HEAD',
    );
  });

  it('registers the Help guide only for Help mode, linked to the worktree skill', async () => {
    const resource = await Effect.runPromise(
      Effect.provideService(helpHowToGit.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
    );
    expect(resource).toMatchObject({ name: 'help-how-to-git', kind: 'skill', when: PO_HELP_WHEN });
    expect(resource.relations?.map((relation) => relation.skill)).toEqual([
      'codemode-how-to-git',
      'codemode-how-to-self-improve',
    ]);
    const body = await resource.read();
    for (const rule of [
      'name: help-how-to-git',
      "service: 'po-git'",
      "scope: 'history'",
      'prune({ dryRun: true })',
      'how to reverse',
    ])
      expect(body).toContain(rule);
    const generated = await readFile(path.resolve(import.meta.dirname, '../../generated/server.ts'), 'utf8');
    expect(generated).toContain('resource/help-how-to-git.server');
  });
});
