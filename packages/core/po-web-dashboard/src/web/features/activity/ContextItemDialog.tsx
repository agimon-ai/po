import type { ContextItemDetail, ContextItemKind, ContextToolWarning } from '@agimon-ai/po-core/contextApi';
import { currentLocale, useT } from '@agimon-ai/po-core/web';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Panel,
  Spinner,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { fetchContextItemDetail } from '../../lib/contextDetailApi';

/**
 * What one row of the composition actually is.
 *
 * The panel answers "what does this cost"; a reader who clicks a row is asking
 * the follow-up, "and what am I paying for". That is the description the model
 * reads, the schema it is handed, and for a tool the split between the two,
 * because the two are cut differently: prose comes out with the package, a
 * schema only with the tool.
 *
 * Fetched on open rather than carried by the projection. The full text of every
 * tool in a composition is an order of magnitude larger than the figures, and
 * is wanted one row at a time.
 */

function tokens(value: number): string {
  return `~${value.toLocaleString(currentLocale())}`;
}

interface Target {
  itemKind: ContextItemKind;
  name: string;
  owner: string;
}

export interface ContextItemDialogProps {
  sessionId: string | null;
  target: Target | null;
  warnings?: readonly ContextToolWarning[];
  onClose: () => void;
}

export function ContextItemDialog({ sessionId, target, warnings, onClose }: ContextItemDialogProps) {
  const t = useT();
  const [detail, setDetail] = useState<ContextItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const itemKind = target?.itemKind ?? null;
  const name = target?.name ?? null;

  // A second click must not show the first row's answer for a frame, so the
  // reset happens during render rather than in the effect that refetches.
  const request =
    sessionId === null || itemKind === null || name === null ? null : `${sessionId}\u0000${itemKind}\u0000${name}`;
  const [shown, setShown] = useState<string | null>(null);
  if (shown !== request) {
    setShown(request);
    setDetail(null);
    setError(null);
  }

  useEffect(() => {
    if (sessionId === null || itemKind === null || name === null) return;
    // A reply that lands after the reader moved on belongs to a row that is no
    // longer open, so it is dropped rather than painted.
    let live = true;
    void fetchContextItemDetail(sessionId, itemKind, name).then((result) => {
      if (!live) return;
      if (result.ok) setDetail(result.detail);
      else setError(result.error);
    });
    return () => {
      live = false;
    };
  }, [sessionId, itemKind, name]);

  if (target === null) return null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent width="lg" data-testid="context-item-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle data-testid="context-item-title">
            {target.itemKind === 'prompt' ? t('webDashboard.activity.systemPromptLower', 'system prompt') : target.name}
          </DialogTitle>
          <span className="text-sm text-po-dim">
            {target.itemKind} · {target.owner}
          </span>
        </DialogHeader>
        <DialogBody>
          {target.itemKind === 'tool' && warnings && warnings.length > 0 ? (
            <Section title={t('webDashboard.activity.sectionWarnings', 'warnings')}>
              <ul data-testid="context-item-warnings" aria-live="polite" className="flex flex-col gap-3">
                {warnings.map((warning, index) => (
                  <li key={index} className="flex flex-col gap-1 text-sm break-words">
                    <span className="text-po-yellow">{warning.source}</span>
                    <span className="text-sm text-po-dim">{warning.path}</span>
                    <p className="text-po-text">{warning.message}</p>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {error !== null ? (
            <p data-testid="context-item-error" className="text-sm text-po-dim">
              {error}
            </p>
          ) : detail === null ? (
            <p data-testid="context-item-loading" className="flex items-center gap-2 text-sm text-po-dim">
              <Spinner />
              {t('webDashboard.activity.readingInventory', "reading the session's inventory")}
            </p>
          ) : (
            <ContextItemBody detail={detail} />
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function ContextItemBody({ detail }: { detail: ContextItemDetail }) {
  const t = useT();
  if (detail.itemKind === 'prompt') return <PromptBody detail={detail} />;
  return (
    <div className="flex flex-col gap-3">
      {detail.itemKind === 'tool' ? <ToolCost detail={detail} /> : <SkillFacts detail={detail} />}

      {detail.itemKind === 'skill' || detail.description !== undefined ? (
        <Section title={t('webDashboard.activity.sectionDescription', 'description')}>
          <p
            data-testid="context-item-description"
            className="text-base leading-relaxed whitespace-pre-wrap text-po-text"
          >
            {detail.description}
          </p>
        </Section>
      ) : null}

      {detail.itemKind === 'skill' && detail.body !== undefined ? (
        <Section title={t('webDashboard.activity.sectionBody', 'body')}>
          <Pre testId="context-item-body">{detail.body}</Pre>
        </Section>
      ) : null}

      {detail.itemKind === 'tool' && detail.promptSnippet !== undefined ? (
        <Section title={t('webDashboard.activity.sectionPromptSnippet', 'prompt snippet')}>
          <Pre testId="context-item-snippet">{detail.promptSnippet}</Pre>
        </Section>
      ) : null}

      {detail.itemKind === 'tool' && detail.promptGuidelines !== undefined ? (
        <Section title={t('webDashboard.activity.sectionPromptGuidelines', 'prompt guidelines')}>
          <ul data-testid="context-item-guidelines" className="flex flex-col gap-1">
            {detail.promptGuidelines.map((line) => (
              <li key={line} className="text-sm leading-relaxed text-po-dim">
                {line}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {detail.itemKind === 'tool' && detail.parameters !== undefined ? (
        <Section title={t('webDashboard.activity.sectionParameters', 'parameters')}>
          <Pre testId="context-item-schema">{JSON.stringify(detail.parameters, null, 2)}</Pre>
        </Section>
      ) : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-lg font-semibold text-po-hi">{title}</span>
      {children}
    </div>
  );
}

function Pre({ testId, children, tall = false }: { testId: string; children: string; tall?: boolean }) {
  return (
    <Panel className={`overflow-auto bg-po-deep px-3 py-2 ${tall ? 'max-h-[60vh]' : 'max-h-64'}`}>
      <pre data-testid={testId} className="text-sm leading-relaxed whitespace-pre-wrap text-po-dim">
        {children}
      </pre>
    </Panel>
  );
}

/**
 * The whole prompt, and the two things a figure alone would mislead about.
 *
 * The count overlaps the panel's own total, because the tool prose and skill
 * listings priced there are inside this text. And a session that has sent
 * nothing has no built prompt to show: assembling one would fire the hooks that
 * a real turn fires, so the pre-hook base is shown and named as such.
 */
function PromptBody({ detail }: { detail: Extract<ContextItemDetail, { itemKind: 'prompt' }> }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3">
      <div data-testid="context-item-cost" className="flex flex-col gap-1">
        <Row label={t('webDashboard.activity.rowPrompt', 'prompt')} value={tokens(detail.tokens)} strong />
        <p className="text-sm text-po-dim">
          {t(
            'webDashboard.activity.promptOverlapNote',
            'counted apart from the panel total: the tool and skill prose priced there is part of this text',
          )}
        </p>
        {detail.stage === 'base' ? (
          <p data-testid="context-item-stage" className="text-sm text-po-dim">
            {t(
              'webDashboard.activity.promptBaseNote',
              'this session has sent nothing yet, so this is the prompt before packages add to it at the first message',
            )}
          </p>
        ) : null}
      </div>
      <Section title={t('webDashboard.activity.sectionText', 'text')}>
        <Pre testId="context-item-prompt" tall>
          {detail.text}
        </Pre>
      </Section>
    </div>
  );
}

/** A tool is paid twice, so the split is the useful figure rather than the total. */
function ToolCost({ detail }: { detail: Extract<ContextItemDetail, { itemKind: 'tool' }> }) {
  const t = useT();
  return (
    <div data-testid="context-item-cost" className="flex flex-col gap-1">
      <Row label={t('webDashboard.activity.rowSchema', 'schema')} value={tokens(detail.tokens.schemaTokens)} />
      <Row
        label={t('webDashboard.activity.systemPromptLower', 'system prompt')}
        value={tokens(detail.tokens.promptTokens)}
      />
      <Row label={t('webDashboard.activity.rowTotal', 'total')} value={tokens(detail.tokens.totalTokens)} strong />
      {detail.active ? null : (
        <p className="text-sm text-po-dim">
          {t('webDashboard.activity.notSentToModel', 'not sent to the model; costs nothing until switched on')}
        </p>
      )}
    </div>
  );
}

function SkillFacts({ detail }: { detail: Extract<ContextItemDetail, { itemKind: 'skill' }> }) {
  const t = useT();
  return (
    <div data-testid="context-item-cost" className="flex flex-col gap-1">
      <Row label={t('webDashboard.activity.rowListing', 'listing')} value={tokens(detail.tokens)} strong />
      {detail.filePath ? <Row label={t('webDashboard.activity.rowFile', 'file')} value={detail.filePath} /> : null}
      {detail.modelInvocable ? null : (
        <p className="text-sm text-po-dim">
          {t('webDashboard.activity.notOfferedToModel', 'not offered to the model')}
        </p>
      )}
    </div>
  );
}

function Row({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-sm text-po-dim">{label}</span>
      <span className={`truncate text-sm ${strong ? 'font-semibold text-po-text' : 'text-po-dim'}`}>{value}</span>
    </div>
  );
}
