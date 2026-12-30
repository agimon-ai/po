import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';

export type FileSystemResolver = () => FileSystem | undefined;
export type FileToolInvocation = typeof PoInvocation.Service;
