export {
  assertToolContract,
  TOOL_CONTRACT_SAFETY_CHARS,
  type ToolContractFixtures,
  type ToolContractReport,
} from '../services/toolContract';
export {
  poHubChannelHarness,
  type PoHubChannelHarness,
  type PoHubChannelHarnessOptions,
} from '../services/hubChannelHarness';
export { assertContractSurface, type ApiSurfaceOptions } from '../services/apiSurfaceAssert';
export { mountPackageApi, type MountedPackageApi, type MountPackageApiOptions } from '../services/packageApiHarness';
// Real host pieces for integration tests; replaces the deprecated main, contextDetailStore and transition subpaths.
export { HeadlessHost } from '../systems/main/adapters/headlessHost';
export { createHeadlessSessionHost, restoreHeadlessSelection } from '../systems/main/adapters/headlessSessionHost';
export type { HeadlessHostOptions, ResolvedHeadlessResource } from '../systems/main/types/headlessHost';
export { readContextDetail, writeContextDetail } from '../services/contextDetailStore';
export { createFileAccess, readAccessibleFile } from '../services/fileAccess';
