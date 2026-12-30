import { defineSessionStore } from '@agimon-ai/po-core/web';

/**
 * Whether the Artifacts boards section shows its empty state, per session. The
 * section header's New button reads it and steps back so the empty state's New
 * is the one primary step.
 */
export const canvasBoardsEmpty = defineSessionStore<boolean>(false);
