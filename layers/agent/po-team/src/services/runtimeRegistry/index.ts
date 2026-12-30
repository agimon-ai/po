import { PI_RUNTIME_NAME } from '../../types/environment';

/** Only Pi runs in the native child-session service. */
export function isPiRuntime(runtime: string | undefined): boolean {
  return (runtime ?? PI_RUNTIME_NAME).trim() === PI_RUNTIME_NAME;
}
