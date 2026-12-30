import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PO_SCAFFOLD_AUTHORITY_SERVICE, PO_SCAFFOLD_SERVICE, PO_SCAFFOLD_TENANCY_SERVICE } from '../constants/scaffold';
import type { PoScaffoldRegistry } from '../services/scaffoldRegistry/type';
import type { ScaffoldAuthority, ScaffoldTenancy } from '../types/scaffold';

export const SCAFFOLD_REGISTRY_CONTRACT = defineServiceContract<PoScaffoldRegistry>()(PO_SCAFFOLD_SERVICE, {
  scope: 'host',
  description: 'Register template sets that the scaffold namespace and the Templates settings pages offer.',
});

/** Bound by a hosted service so sets belong to orgs and people; a computer binds nothing. */
export const SCAFFOLD_TENANCY_CONTRACT = defineServiceContract<ScaffoldTenancy>()(PO_SCAFFOLD_TENANCY_SERVICE, {
  scope: 'host',
  description: "Resolves a verified person's org and personal template set folders.",
});

/** Host-scoped authority for trusted admission, settings, atomic pointers, and cross-scope leases. */
export const PO_SCAFFOLD_AUTHORITY_CONTRACT = defineServiceContract<ScaffoldAuthority>()(
  PO_SCAFFOLD_AUTHORITY_SERVICE,
  {
    scope: 'host',
    description:
      'Coordinates scaffold admission records, effective settings, atomic revision pointers, and fenced leases.',
  },
);
