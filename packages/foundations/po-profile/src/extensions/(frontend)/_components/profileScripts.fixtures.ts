import type { ManagementScriptList, ManagementScriptSource } from '../../../types/profileManagement';
import type { ProfileScriptReview } from './profileScriptsTypes';

export const pendingScript: ManagementScriptSource = {
  name: 'summarize-notes',
  session: 'session-morning-review',
  revision: 'pending-reviewed-2',
  code: `export default function summarize(notes: string[]) {
  const unique = [...new Set(notes.map(note => note.trim()))];
  return unique.filter(Boolean).join("\\n");
}`,
};
export const permanentScript: ManagementScriptSource = {
  name: 'summarize-notes',
  revision: 'permanent-reviewed-1',
  code: `export default function summarize(notes: string[]) {
  return notes.join("\\n");
}`,
};
export const scriptsFixture: ManagementScriptList = {
  permanent: [permanentScript, { name: 'format-report', revision: 'report-1' }],
  pending: [pendingScript, { name: 'collect-links', session: 'session-research', revision: 'links-1' }],
};
export const pendingReview: ProfileScriptReview = { source: pendingScript };
export const replacementReview: ProfileScriptReview = { source: pendingScript, permanent: permanentScript };
export const longReview: ProfileScriptReview = {
  source: {
    ...pendingScript,
    name: 'prepare-weekly-review-with-detailed-follow-up-notes',
    code: `// Full source, including long lines and every helper.\n${Array.from({ length: 48 }, (_, index) => `const note${index + 1} = "Review item ${index + 1}: keep the original source and follow-up context available for the next session.";`).join('\n')}\n\nexport default function review() {\n  return [${Array.from({ length: 48 }, (_, index) => `note${index + 1}`).join(', ')}];\n}`,
  },
};
