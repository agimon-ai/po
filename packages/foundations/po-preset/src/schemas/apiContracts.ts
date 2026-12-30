import {
  defineApiContract,
  SessionPickRequestId,
  SessionPickResponse,
  SessionPickOptions,
  jsonApiResponses,
} from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

export const PresetPickSchema = Type.Object(
  { requestId: SessionPickRequestId, preset: Type.String({ minLength: 1, maxLength: 512 }) },
  { additionalProperties: false },
);

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'preset.current',
      scope: 'session',
      basePath: 'preset',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the current session selection.',
      responses: jsonApiResponses(Type.Object({ preset: Type.String(), activeLayers: Type.Array(Type.String()) })),
    },
    {
      id: 'preset.options',
      scope: 'session',
      basePath: 'preset',
      path: '/options',
      method: 'GET',
      authentication: 'owner',
      description: 'Read available session choices.',

      responses: jsonApiResponses(SessionPickOptions),
    },
    {
      id: 'preset.pick',
      scope: 'session',
      basePath: 'preset',
      path: '/pick',
      method: 'POST',
      authentication: 'owner',
      description: 'Submit a correlated session selection.',
      body: { required: true, contentType: 'application/json', schema: PresetPickSchema },
      responses: jsonApiResponses(SessionPickResponse),
    },
  ],
  sockets: [],
  dynamic: [],
});
export default apiContracts;
