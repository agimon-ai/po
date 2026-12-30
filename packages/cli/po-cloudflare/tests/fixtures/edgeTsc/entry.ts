import { dirValue } from './dir';
import { value } from './x';

// Typechecks only when both imports resolve to their `.edge` variants.
export const both: string = `${value.toUpperCase()}${dirValue.toUpperCase()}`;
