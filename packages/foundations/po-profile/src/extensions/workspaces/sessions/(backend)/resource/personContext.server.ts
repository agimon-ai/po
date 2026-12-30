import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { PERSON_PROFILE_CONTRACT } from '../../../../../services/personProfile';
import { formatPersonContext, participantIds, PERSON_CONTEXT_ROSTER_LIMIT } from '../_lib/personContext';
import sessionRoot from '../root.server';

export default defineContribution(
  Effect.map(sessionRoot.tag, ({ host, scope }) => ({
    name: 'po/person-profile',
    kind: 'context' as const,
    async read(execution: PoHeadlessExecutionContext) {
      // Read per call: the host's person profiles may be rebound while the session runs.
      const service = scope.resolve(PERSON_PROFILE_CONTRACT);
      if (!service) return '';
      const starter = await service.read(host.context.startedBy);
      const ids = new Set([starter.id]);
      for await (const id of participantIds(execution.session, host.context.sessionId)) ids.add(id);
      const people = await Promise.all(
        [...ids].slice(0, PERSON_CONTEXT_ROSTER_LIMIT).map(async (id) => {
          const person = id === starter.id ? starter : await service.findById(id);
          return {
            profileId: id,
            name: person?.name,
            role: person?.role,
            objective: person?.objective,
            about: person?.aboutMe,
          };
        }),
      );
      return formatPersonContext(people, ids.size);
    },
  })),
);
