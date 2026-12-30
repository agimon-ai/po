import { type ApiTransport, createApiClient, sessionApiAddress } from '@agimon-ai/po-core/native';
import { useMemo } from 'react';

import { routes } from '../../../types/apiRoutes';
import type { ObjectivesClient } from './objectivesModel';

/** Undefined while the page's own computer cannot be reached. */
export function useObjectivesClient(request: ApiTransport | undefined): ObjectivesClient | undefined {
  return useMemo(
    () =>
      request &&
      createApiClient(routes, {
        scopes: ['host'],
        basePath: 'objectives',
        transport: request,
        sessionAddress: sessionApiAddress,
      }).host,
    [request],
  );
}
