// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';

const MARKDOWN_FILE = /\.mdx?$/iu;
const EM_DASH = '\u2014';
const MAX_FINDINGS = 10;

function normalize(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

export const docsNoEmDash: RuleDefinition = {
  preflight: true,
  rule: 'Do not use em dashes (U+2014) in documentation. Use commas, colons, periods, or parentheses instead.',
  rationale:
    'Repository policy disallows em dashes in docs, UI copy, scripts, and prompts for clean, consistent prose.',
  check(filePath) {
    const normalized = normalize(filePath);
    if (!MARKDOWN_FILE.test(normalized) || normalized.includes('/node_modules/') || !fs.existsSync(filePath)) {
      return null;
    }
    const fileLines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/u);
    const hits: number[] = [];
    for (let index = 0; index < fileLines.length; index += 1) {
      if (fileLines[index].includes(EM_DASH)) hits.push(index + 1);
    }
    if (hits.length === 0) return null;
    const shown = hits
      .slice(0, MAX_FINDINGS)
      .map((line) => `line ${line}`)
      .join(', ');
    const more = hits.length > MAX_FINDINGS ? `, and ${hits.length - MAX_FINDINGS} more` : '';
    return `Em dash (U+2014) found in documentation at ${shown}${more}. Replace with a colon, comma, period, or parentheses.`;
  },
};

export const docsNoAiSlop: RuleDefinition = {
  rule: 'Write direct, concrete documentation without AI-slop rhetorical patterns, generic boilerplate openings, or sales pitch and marketing hype. Open straight to the point with what the system actually is or a concrete scenario, not generic client-server platitudes ("X separates running from displaying") or low-level transport dumps in a high-level overview. Avoid stacked anaphora ("If X, someone Y. If A, someone B. If C, someone D."), punchy slogan summaries, dramatic negative phrasing ("cannot recover a decision nobody recorded"), and empty meta headings such as "## Vision" or "## Why it matters".',
  rationale:
    'Generic openings, sales hype, rhetorical filler, and mismatched abstraction levels pad documentation without teaching the reader how the system works. Direct, concrete prose inspired by 12factor.net respects the reader and stays accurate as the product changes.',
  passExamples: [
    'Po is an opinionated agent harness and framework that brings agents across platforms: local servers, edge runtimes, web, desktop, and native mobile.',
    'You ask an agent to update a settings screen and step away for lunch. Before you finish eating, it pings you to ask how to start the app, asks for a screenshot because it cannot see the page it just changed, and brings back a layout you rejected yesterday.',
  ],
  failExamples: [
    'Po separates running an agent from displaying it. One headless server owns workspaces, sessions, tools, approvals, and durable transcripts. Web, desktop, phone, and terminal clients connect to that server to show its state without running their own agent engine.',
    "If an agent cannot find its tools, someone explains where they are. If it cannot see the screen it is changing, someone supplies a screenshot. If yesterday's decision is lost, someone repeats it. That person is doing work the product should have handled.",
    "It cannot recover a decision nobody recorded, inspect a screen it cannot reach, or grant permission on someone's behalf.",
    '## Vision',
  ],
};

export const docsPlainLanguage: RuleDefinition = {
  rule: 'Use plain, ordinary language in documentation. Replace contrived metaphors, buzzwords, vague slogans, and useless invented terminology (such as "durable approval", "durable phone approval", "durable approval flow", "durable transcripts", or "durable standing responsibilities") with direct words a reader understands on first read: say what the feature actually does (for example, "approve work asynchronously from your phone", "requests wait until you answer, even if you go offline", or "saved conversation history"). Do not drop unexplained internal API names, method calls, or storage keys into conceptual sections before introducing the concept.',
  rationale:
    'Contrived metaphors ("becoming their dispatcher", "screenshot courier"), invented product jargon ("durable approval"), and premature internal identifiers force readers to decode the prose instead of understanding what the product actually does.',
  passExamples: [
    'One person should be able to let 100 agents work without constant supervision.',
    'Exposing the relevant state as a self-contained story lets the agent inspect the rendered screen directly instead of asking someone for screenshots.',
    'Your agents get on with the work and ask when they need a decision. Answer from your phone when it suits you: approve the work, or mark what to change, and they carry on.',
  ],
  failExamples: [
    'One person should be able to let 100 agents work without becoming their dispatcher.',
    'Exposing the relevant state as a self-contained story means the person does not have to act as a screenshot courier.',
    'Assistants pause on durable phone approvals when a decision is needed, backed by durable approval flows.',
  ],
};

export const docsNoPrematureFeatureDumps: RuleDefinition = {
  rule: 'Do not stuff long parenthetical inventories of unfamiliar feature names, modes, or packages into an introduction or overview before the reader knows what they are. Introduce each capability in the section that explains it.',
  rationale:
    'Listing a dozen undefined product terms inside brackets at the top of a document overwhelms new readers and duplicates the sections that follow.',
  passExamples: [
    'Some of the capabilities below already ship in Po, while others describe active product direction. Each section notes what ships today versus what is directional.',
  ],
  failExamples: [
    'Some of the capabilities below already ship in Po (Help mode, Po Brain capability discovery, on-demand skills, scaffolding templates, the story-backed style system, Po Lint hooks, workflow recovery evidence, structured user-feedback prompts, durable approval cards, and plugin-replaceable interfaces).',
  ],
};

export const docsGroundedClaims: RuleDefinition = {
  rule: 'Ground every claim about shipped capabilities in what actually exists under packages/ and layers/. State active or unfinished product direction plainly instead of presenting planned behavior as already shipped.',
  rationale:
    'Documentation that blurs shipped primitives with aspirational goals misleads both contributors and users trying to build on Po.',
  passExamples: [
    'Approval requests (`packages/foundations/po-approval`) and remote phone approval (`packages/foundations/po-remote`) ship today; continuing unrelated work inside the same session while an approval waits is active product direction.',
  ],
  failExamples: [
    'Po automatically continues all unrelated work unattended around every pending approval across every tool.',
  ],
};

export const docsNoOpaqueInternals: RuleDefinition = {
  rule: 'Do not leave unexplained internal tracking codes, milestone labels, PR follow-up checklists, private helper or test filenames, or agent audit disclaimers in documentation. Remove opaque shorthand such as "C6 roster verification", "C9 election", "Six follow-up plans A through F", raw internal class names ("ServerAppliedGenerationMap", "DiNodeCell"), and notes like "This flow is not verified live here." Explain how the system works in plain terms for a human reader, and link to the owning package README for deep implementation details.',
  rationale:
    'Architecture and product docs become unreadable when internal ticket codes, roadmap checklists, and private helper names accumulate in prose. Readers want to understand how the system fits together, not decode internal project shorthand.',
  passExamples: [
    'po-mesh verifies which hosts belong to the mesh, elects the active host, and encrypts peer-to-peer traffic.',
    'Running sessions keep their loaded code; rebuilt packages swap cleanly for new mounts or checkpoints without interrupting active work.',
  ],
  failExamples: [
    'po-mesh owns C6 roster verification, C9 election, and sealed peer transport.',
    'Six follow-up plans remain outside this transaction boundary: A: database migration governance... B: rewindable agent documents...',
    'The CLI ServerAppliedGenerationMap tracks what actually runs per scope. See serverScopeInstall.ts and serverScopeRegistryStartup.test.ts. This flow is not verified live here.',
  ],
};
