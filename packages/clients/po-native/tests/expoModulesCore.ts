// Tests run in Node without native modules: an optional one is absent, a required one refuses.
export const requireOptionalNativeModule = (): null => null;
export function requireNativeModule(name: string): never {
  throw new Error(`Native module ${name} is unavailable in tests.`);
}
