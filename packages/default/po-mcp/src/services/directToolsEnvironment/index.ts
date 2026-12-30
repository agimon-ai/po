import { DIRECT_TOOLS_ENV, NO_DIRECT_TOOLS } from '../../schemas/directTools';
import { DirectToolFilter } from '../directTools';

/** Reads a child agent's MCP tool selection from the admitted environment. */
export function readDirectToolFilter(
  environment: Readonly<Record<string, string | undefined>> = {},
): DirectToolFilter | undefined {
  const raw = environment[DIRECT_TOOLS_ENV];
  if (raw === undefined || raw === '') return undefined;
  if (raw === NO_DIRECT_TOOLS) return new DirectToolFilter([]);
  return new DirectToolFilter(raw.split(','));
}
