import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { SCAFFOLD_SOURCE } from '../../constants/scaffold';
import type { ScaffoldSetView } from '../../types/scaffold';
import type { ScaffoldLibrary } from '../scaffoldLibrary/type';

const MAX_SETS = 50;
const HELP_MODE = PO_HELP_WHEN.state['mode'];

/** Template sets as settled artifacts, plus the Help-only scaffoldAuthor namespace. Metadata only. */
export function scaffoldLatentOffers(
  sets: readonly ScaffoldSetView[],
  selection: PoHeadlessSelection,
): readonly PoLatentOffer[] {
  return [
    ...sets.slice(0, MAX_SETS).map((set): PoLatentOffer => ({
      id: `scaffold:${set.id}`,
      kind: 'settled-artifact',
      label: set.label,
      description: `${set.description} (${set.templates.length} templates, ${set.origin})`,
      source: SCAFFOLD_SOURCE,
      active: set.enabled,
      guide: 'codemode-how-to-scaffold',
      ...(set.origin === 'plugin' && set.owner ? { unlocks: [`plugin:${set.owner}`] } : {}),
    })),
    {
      id: 'namespace:scaffoldAuthor',
      kind: 'namespace',
      label: 'scaffoldAuthor',
      description: 'Save, edit and remove template sets while Help mode is on.',
      source: SCAFFOLD_SOURCE,
      active: selection.state?.['mode']?.includes(HELP_MODE) === true,
      requestVia: 'modes.enable',
      activationHint: `modes.enable({ id: '${HELP_MODE}', reason })`,
      guide: 'codemode-how-to-scaffold-author',
      when: PO_HELP_WHEN,
      unlocks: ['scaffoldAuthor'],
    },
  ];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishScaffoldLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  library: Pick<ScaffoldLibrary, 'list'>,
  selection: () => PoHeadlessSelection,
  lifetime: AbortSignal,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(SCAFFOLD_SOURCE, async (signal) =>
      scaffoldLatentOffers(await library.list(signal ? AbortSignal.any([signal, lifetime]) : lifetime), selection()),
    ),
  );
}
