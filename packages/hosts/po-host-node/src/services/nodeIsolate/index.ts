import vm from 'node:vm';

/** A fresh guest for one live-object isolate run. Only install values wrapped by the membrane. */
export function createNodeScriptRealm() {
  const context = vm.createContext(Object.create(null), {
    name: 'po-codemode',
    codeGeneration: { strings: false, wasm: false },
  });
  const intrinsics = vm.runInContext('({ Error, Promise, Object, Array, Function })', context) as Pick<
    typeof globalThis,
    'Error' | 'Promise' | 'Object' | 'Array' | 'Function'
  >;
  return {
    intrinsics,
    builtins: new Set<string>(vm.runInContext('Object.getOwnPropertyNames(globalThis)', context)),
    defineGlobal(name: string, value: unknown, enumerable = false) {
      Object.defineProperty(context, name, { value, enumerable });
    },
    installGuard(source: string, stop: unknown, deadline: number) {
      const install = vm.runInContext(source, context) as (stop: unknown, at: number) => void;
      install(stop, deadline);
    },
    compile(code: string, filename: string) {
      const script = new vm.Script(code, { filename });
      return (timeout?: number): unknown =>
        script.runInContext(context, timeout === undefined ? undefined : { timeout });
    },
  };
}
