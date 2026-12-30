import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_FS_SERVICE, type FileSystem } from '@agimon-ai/po-core/platform';
import { PO_HOST_CRYPTO_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { FileTagCrypto, ResolveInputPathOptions } from '@agimon-ai/po-hashline/files';

import { createHeadlessEditTool } from '../../../../../services/editTool';

export default defineMcpTool((context: PoMcpPluginContext) => {
  const filesystem = context.services.get<FileSystem>(PO_FS_SERVICE);
  if (!filesystem) throw new Error('Edit filesystem service is unavailable.');
  if (!context.path) throw new Error('Host Path service is unavailable.');
  const hostCrypto = context.services.get<FileTagCrypto>(PO_HOST_CRYPTO_CONTRACT.name);
  if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
  const hostRuntime = context.services.get<ResolveInputPathOptions>(PO_HOST_RUNTIME_CONTRACT.name);
  return {
    ...createHeadlessEditTool(filesystem, { paths: context.path, hostCrypto, hostRuntime }),
    description:
      "Edit or patch an existing file in the Po session's repository on the host machine. Replace or delete line ranges using the file hash and anchors (such as 5#abc) from this server's read, grep, edit, or write tool. Each from and to holds one anchor; empty content deletes the range. Files over 8 MiB are refused.",
  };
});
