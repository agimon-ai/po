import { identityIssuer } from '../accountTrust';

/** Persist only an origin. A failed reset never activates the new issuer. */
export function createIssuerSelection(ports: {
  read(): Promise<string | undefined>;
  write(issuer: string): Promise<void>;
  defaultIssuer(): string;
  reset(issuer: string): Promise<void>;
}) {
  let queue: Promise<unknown> = Promise.resolve();
  const selected = async () => identityIssuer((await ports.read()) ?? ports.defaultIssuer());
  return {
    selected,
    select(this: void, value: string): Promise<string> {
      const issuer = identityIssuer(value);
      const operation = queue.then(async () => {
        const previous = await selected();
        if (previous === issuer) return issuer;
        await ports.reset(previous);
        await ports.write(issuer);
        return issuer;
      });
      queue = operation.catch(() => undefined); // The caller gets the error; a later selection can retry.
      return operation;
    },
  };
}
