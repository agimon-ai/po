import { PoHeadlessHost, type PoHeadlessToolRestriction } from '@agimon-ai/po-core/headless';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

export default defineContribution(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const tempDir = agent.context.environment?.[PO_SESSION_TEMP_DIR] ?? host.context.environment?.[PO_SESSION_TEMP_DIR];
    const allowTempWrites =
      typeof tempDir === 'string' && path.isAbsolute(tempDir) && scope.resolve(PO_FS_CONTRACT) !== undefined;
    return {
      when: { state: { mode: 'plan' } },
      excludedTools: allowTempWrites ? [] : ['write', 'edit'],
    } satisfies PoHeadlessToolRestriction;
  }),
);
