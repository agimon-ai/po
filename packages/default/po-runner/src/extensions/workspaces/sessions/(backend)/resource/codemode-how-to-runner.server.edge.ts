import { defineContribution } from '@agimon-ai/po-core/pluginAbi';

import { RUNNER_UNAVAILABLE_MESSAGE } from '../../../../../constants/runners';

export default defineContribution({
  name: 'codemode-how-to-runner',
  description: 'Foreground Bash availability and runner limits on this Worker.',
  kind: 'skill' as const,
  pinned: true,
  read: () =>
    `${RUNNER_UNAVAILABLE_MESSAGE}\nWhen the host provides a shell and the direct bash tool is active, pass command as an array of short foreground commands. Execution stops on the first failure. Background and interactive commands and the runner code-mode namespace are unavailable. Do not claim commands ran or invent runner IDs. Use the namespaces this session actually provides.`,
});
