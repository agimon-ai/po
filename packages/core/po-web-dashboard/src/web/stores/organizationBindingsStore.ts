import { createContext } from 'react';

import type { OrganizationBinding } from '../lib/orgChartDestination';

export const OrganizationBindings = createContext<readonly OrganizationBinding[] | undefined>(undefined);
