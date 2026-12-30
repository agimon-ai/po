import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { EMPTY_PACKAGE_RESOURCE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

import type { SandboxServerScope } from './sandboxScope';

const SKILL = 'src/prompts/help-how-to-sandbox/SKILL.md';

export function createSandboxSkillResource(
  root: SandboxServerScope,
  resources: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
): PoHeadlessResource | undefined {
  if (!root.service) return undefined;
  return {
    name: 'help-how-to-sandbox',
    description:
      'Set up workspace sandboxes (system, unkernel MicroVM, container): check each backend, switch a workspace on, verify where a session runs, and troubleshoot failures.',
    when: PO_HELP_WHEN,
    kind: 'skill',
    path: resources.path(import.meta.url, SKILL),
    read: () => resources.read(import.meta.url, SKILL),
  };
}
