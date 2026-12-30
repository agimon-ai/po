import {
  PO_HOST_CRYPTO_SERVICE,
  PO_HOST_RUNTIME_SERVICE,
  type PoHostCryptoService,
  type PoHostRuntimeService,
} from '@agimon-ai/po-contract';
import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_FS_SERVICE, type FileSystem } from '@agimon-ai/po-core/platform';

import { createHeadlessGrepTool } from '../../../../../services/grepTool';

export default defineMcpTool((context: PoMcpPluginContext) => {
  const filesystem = context.services.get<FileSystem>(PO_FS_SERVICE);
  if (!filesystem) throw new Error('Grep filesystem service is unavailable.');
  if (!context.path) throw new Error('Host Path service is unavailable.');
  const hostCrypto = context.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_SERVICE);
  if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
  const hostRuntime = context.services.get<PoHostRuntimeService>(PO_HOST_RUNTIME_SERVICE);
  return {
    ...createHeadlessGrepTool(filesystem, context.path, hostCrypto, hostRuntime),
    description:
      "Search file contents in the Po session's repository on the host machine (ripgrep, regex or literal, code search). Respects .gitignore. Matches include file hashes and line anchors for this server's edit tool.",
  };
});
