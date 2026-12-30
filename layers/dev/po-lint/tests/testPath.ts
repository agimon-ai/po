import { makePlatform } from '@agimon-ai/po-core/platform';
import { createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';

const testPlatform = Effect.runSync(Effect.provide(makePlatform, createNodePlatformBaseLayer()));
export const testPath = testPlatform.path!;
export const testModuleLoader = testPlatform.moduleLoader!;
