import { eligibleMessages } from '../messageAnchors';
import type { LineagePrompt } from './type';

const CONTINUATION = /^(?:please )?(?:continue|go ahead|yes|ok(?:ay)?|proceed|keep going|carry on)[.!\s]*$/i;
const CORRECTION =
  /\b(?:instead|actually|replace|supersede|correction|rather than|no longer|do not|don't|change (?:the|that)|new (?:goal|objective))\b/i;

export function promptLineage(entries: readonly unknown[]) {
  const substantive: LineagePrompt[] = [];
  let continuation: LineagePrompt | undefined;
  for (const message of eligibleMessages(entries)) {
    if (message.role !== 'user') continue;
    const source = message.text.trim();
    const text = source.length > 800 ? source.slice(0, 480) + ' [truncated] ' + source.slice(-300) : source;
    const entryId = message.entryId;
    if (CONTINUATION.test(source)) {
      continuation = { entryId, text, kind: 'continuation' };
      continue;
    }
    continuation = undefined;
    const kind = !substantive.length ? 'objective' : CORRECTION.test(source) ? 'correction' : 'request';
    substantive.push({ entryId, text, kind });
  }

  // Reserve the original objective and recent corrections even across long runs of follow-ups.
  const corrections = substantive.filter((prompt) => prompt.kind === 'correction').slice(-3);
  const prompts = substantive.filter(
    (prompt, i) => i === 0 || corrections.includes(prompt) || i >= substantive.length - 4,
  );
  if (continuation) prompts.push(continuation);
  const block = prompts.length
    ? [
        '<user-prompt-lineage>',
        'Chronological human evidence. Newer explicit corrections supersede conflicting older requests and anchors. Continuations do not replace the objective.',
        ...prompts.map((prompt) => JSON.stringify(prompt).replaceAll('<', '\\u003c')),
        '</user-prompt-lineage>',
      ].join('\n')
    : '';
  return { block, prompts };
}

// Match directives, not general discussion of checkpoint passes or autocompact.
const DIRECTIVE =
  /\b(?:creat(?:e|ing)|generat(?:e|ing)|produc(?:e|ing)|write|run) (?:an? |the )?(?:po )?(?:autocompact )?checkpoint pass(?: \d+)?\b|\b(?:start with exactly|return only|output|emit) (?:the )?(?:decision tag|<shouldcompact>)|\bapply the steering evidence in priority order\b/g;

function normalize(text: string) {
  return text.toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ');
}

export function protocolLeak(summary: string, lineage: ReturnType<typeof promptLineage>): boolean {
  const evidence = lineage.prompts.map((prompt) => normalize(prompt.text));
  for (const section of summary.split(/^[ \t]*##[ \t]+/m).slice(1)) {
    if (!/^(?:Goal|Next Steps)\b/i.test(section)) continue;
    for (const directive of normalize(section).match(DIRECTIVE) ?? []) {
      if (!evidence.some((text) => text.includes(directive))) return true;
    }
  }
  return false;
}
