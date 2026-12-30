import type { ApiScopeClient } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import type { routes } from '../../../types/apiRoutes';
import type { ManagementCatalog } from '../../../types/profileManagement';

export type ProfileManagementApi = ApiScopeClient<typeof routes>;

export function useManagementCatalog(api: ProfileManagementApi | undefined) {
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ api: ProfileManagementApi; catalog?: ManagementCatalog }>();
  useEffect(() => {
    if (!api) return;
    const abort = new AbortController();
    void api
      .management({ signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setLoaded({ api, catalog: result.ok ? result.data : undefined });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ api });
      });
    return () => abort.abort();
  }, [api, revision]);
  const current = loaded?.api === api ? loaded : undefined;
  const catalog = current?.catalog;
  const unavailable = !api || (current !== undefined && catalog === undefined) || catalog?.readiness === 'unavailable';
  return {
    catalog,
    unavailable,
    refresh: () => setRevision((value) => value + 1),
  };
}
