import { fenceGrammarOf, fenceLanguageOf, MERMAID_LANGUAGE } from '../lib/fenceGrammar';
import { hashlineSnippet } from '../lib/hashlineView';
import { CopyButton } from './CopyButton';
import { HashlineLines } from './HashlineLines';
import { MermaidDiagram } from './MermaidDiagram';
import { SyntaxText } from './SyntaxText';

/**
 * A fenced code block: coloured, copyable, and a picture when it is mermaid.
 *
 * DESIGN PATTERNS:
 * - The fence's own word picks the grammar, and an unknown word means plain
 *   text rather than a guess at the wrong language.
 * - Colour and the diagram both arrive asynchronously, so the block always has
 *   the source on screen from the first frame of a streaming reply.
 * - A fence quoting hashline output renders as the read card does: anchors
 *   and file tags are for agents, so neither is shown nor copied.
 *
 * AVOID:
 * - Reading the language anywhere but the fence. A block in a message has no
 *   path, and guessing from the body colours prose as code.
 */

export interface CodeBlockProps {
  /** The block's source, without the fence lines. */
  text: string;
  /** The `language-*` class react-markdown puts on the inner <code>. */
  className?: string | undefined;
}

export function CodeBlock({ text, className }: CodeBlockProps) {
  const language = fenceLanguageOf(className);
  const snippet = language === MERMAID_LANGUAGE ? undefined : hashlineSnippet(text);
  const body =
    language === MERMAID_LANGUAGE ? (
      <MermaidDiagram code={text} />
    ) : snippet !== undefined ? (
      <HashlineLines
        lines={snippet.shown}
        gutter={snippet.gutter}
        grammar={fenceGrammarOf(language)}
        className="overflow-x-auto pr-8 text-sm leading-relaxed text-po-text"
      />
    ) : (
      <SyntaxText
        text={text}
        grammar={fenceGrammarOf(language)}
        className="overflow-x-auto text-sm leading-relaxed text-po-text"
      />
    );
  return (
    <div
      data-slot="code-block"
      data-language={language ?? ''}
      data-hashline={snippet !== undefined ? 'true' : undefined}
      className="relative rounded border border-po-border bg-po-deep p-2.5"
    >
      {body}
      <CopyButton text={snippet?.copyText ?? text} className="absolute top-1.5 right-1.5" />
    </div>
  );
}
