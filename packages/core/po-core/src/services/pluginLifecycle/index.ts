/** Runs ordered cleanup steps to completion before reporting their failures. */
export async function runCleanups(
  steps: Iterable<(() => void | Promise<void>) | undefined>,
  message: string,
): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    if (!step) continue;
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, message);
}
