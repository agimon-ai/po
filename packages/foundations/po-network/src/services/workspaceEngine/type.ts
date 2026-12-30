export interface NetworkEngine {
  route(logbook: string | undefined, lane: string | undefined): 'wake' | 'store' | 'digest' | 'prompt';
  taggedPrompt(prompt: string, groups: readonly string[]): string;
  displayDetails(json: string | undefined, groups: readonly string[]): unknown;
}
