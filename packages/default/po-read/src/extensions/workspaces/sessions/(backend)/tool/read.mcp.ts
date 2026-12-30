import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_FS_SERVICE, type FileSystem } from '@agimon-ai/po-core/platform';
import { PO_HOST_CRYPTO_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { FileTagCrypto, ResolveInputPathOptions } from '@agimon-ai/po-hashline/files';

import { createHeadlessReadTool } from '../../../../../services/readTool';

export default defineMcpTool((context: PoMcpPluginContext) => {
  const filesystem = context.services.get<FileSystem>(PO_FS_SERVICE);
  if (!filesystem) throw new Error('Read filesystem service is unavailable.');
  if (!context.path) throw new Error('Host Path service is unavailable.');
  const hostCrypto = context.services.get<FileTagCrypto>(PO_HOST_CRYPTO_CONTRACT.name);
  if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
  const hostRuntime = context.services.get<ResolveInputPathOptions>(PO_HOST_RUNTIME_CONTRACT.name);
  return {
    ...createHeadlessReadTool(filesystem, context.path, hostCrypto, hostRuntime),
    description:
      "Read a text file from the Po session's repository on the host machine (open, view, cat). Returns a file hash and line anchors such as 5#abc that this server's edit tool requires. Use offset and limit for large files; files over 8 MiB are refused; text is truncated at 2000 lines or 50KB.",
  };
});
