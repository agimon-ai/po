export interface LineagePrompt {
  entryId: string;
  kind: 'objective' | 'correction' | 'request' | 'continuation';
  text: string;
}
