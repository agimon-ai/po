import { defineApiContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { browseActivityChannelType } from '../types/webBrowseActivity';
import { browseFrameMethod, browseSnapshotMethod } from './browseMethods';

const S = Type.String();
const N = Type.Number();

const Tab = Type.Object({ id: S, title: S, url: S, current: Type.Boolean(), lastAccessedAt: N });
const Identity = Type.Object({
  id: S,
  name: S,
  state: Type.Union([Type.Literal('active'), Type.Literal('idle'), Type.Literal('asleep'), Type.Literal('crashed')]),
  window: Type.Union([Type.Literal('headed'), Type.Literal('headless')]),
  profile: Type.Optional(Type.Boolean()),
  lastUsedAt: N,
  tabs: Type.Array(Tab),
});

export const apiContracts = defineApiContract({
  version: 1,
  http: [],
  dynamic: [],
  sockets: [
    ...[browseFrameMethod, browseSnapshotMethod].map((method) => ({
      id: `browse.${method.method}`,
      scope: 'session' as const,
      service: method.service,
      member: method.method,
      kind: 'method' as const,
      direction: 'client-to-server' as const,
      description: `Browser tab ${method.method} through the scoped plugin service.`,
      input: method.input,
      output: method.output,
    })),
    {
      id: 'browse.activity',
      scope: 'session',
      service: 'po.hub',
      member: browseActivityChannelType,
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Browser identities and tabs this session owns.',
      input: Type.Object({ identities: Type.Array(Identity) }),
    },
  ],
});
export default apiContracts;
