import type { BrowseRuntime } from '@agimon-ai/po-browse-tool';

/** The runtime's own profile store, so a delete honours the lease a running browser holds. */
export type BrowseProfileStore = Pick<BrowseRuntime['profileService'], 'list' | 'delete'>;
