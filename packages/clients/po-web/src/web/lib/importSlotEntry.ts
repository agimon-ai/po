/** Imports one verified slot entry as a native ES module; the URL is only known at runtime. */
export async function importSlotEntry(url: string): Promise<Record<string, unknown>> {
  return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
}
