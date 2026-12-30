import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import codeModeFile from '../../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-lint.server';
import helpFile from '../../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-lint.server';

// Resource reads exercise package-relative resolution, not a running session host.
describe('vibe-lint skill resources', () => {
  it('pins the namespace guide without gating it', async () => {
    const codeMode = await Effect.runPromise(
      Effect.provideService(codeModeFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
    );
    expect(codeMode).toMatchObject({ name: 'codemode-how-to-lint', kind: 'skill', pinned: true });
    expect(codeMode).not.toHaveProperty('when');
    expect(codeMode.path).toContain('src/prompts/codemode-how-to-lint/SKILL.md');
    expect(await codeMode.read()).toContain('lint.reviewPending()');
  });

  it('keeps maintenance guidance behind Help mode', async () => {
    const help = await Effect.runPromise(
      Effect.provideService(helpFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
    );
    expect(help).toMatchObject({ name: 'help-how-to-lint', kind: 'skill', when: PO_HELP_WHEN });
    expect(await help.read()).toContain('po-lint/sessions');
  });
});
