import { nativePlugin as identity } from '@agimon-ai/po-identity/extensions/native';

/**
 * Plugins the app ships itself, installed before any computer is paired. They come with the App
 * Store build, so a host never replaces them with a download. ponytail: a hand-kept list; generate
 * it from package.json if it grows past a few entries.
 */
export const bundledPlugins = [identity];
