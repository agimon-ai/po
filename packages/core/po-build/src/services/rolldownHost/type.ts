import type { Rolldown } from 'tsdown';

export type RolldownPlugin = Rolldown.Plugin;

/** The module id an entrypoint imports to get its composed platform. */
export const VIRTUAL_HOST_ENTRY = 'virtual:po-host-entry';
export const RESOLVED_VIRTUAL_HOST_ENTRY = `\0${VIRTUAL_HOST_ENTRY}`;
