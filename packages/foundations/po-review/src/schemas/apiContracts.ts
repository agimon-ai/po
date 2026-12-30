import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';

import { REVIEW_SETTINGS_API_BASE_PATH } from '../types/reviewSettings';
import { ReviewSettingsStateSchema, ReviewSettingsWriteSchema } from './reviewSettings';
const http: PoHttpContract[] = (['host', 'workspace'] as const).flatMap((scope) => {
  const common = {
    scope,
    basePath: REVIEW_SETTINGS_API_BASE_PATH,
    path: '/',
    authentication: 'owner' as const,
    responses: jsonApiResponses(ReviewSettingsStateSchema),
  };
  return [
    { ...common, id: 'read', method: 'GET', description: 'Read registered reviews and inherited model selections.' },
    {
      ...common,
      id: 'save',
      method: 'PUT',
      description: 'Save review settings with an optimistic file hash.',
      body: { contentType: 'application/json', required: true, schema: ReviewSettingsWriteSchema },
    },
  ];
});
export const apiContracts = defineApiContract({ version: 1, http, sockets: [], dynamic: [] });
export default apiContracts;
