import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PO_LINT_REVIEW_CONTRACT } from '@agimon-ai/po-core/lintReview';
import type { PoOperationBeforeEvent, PoOperationBeforeResult } from '@agimon-ai/po-core/operationHook';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';

import { BROWSE_CONTRACT } from '../../../../../schemas/contracts';

const FIXTURE_FIELD = 'po-hook-browse';
const SMOKE_SUBJECT = 'po-hook-browse-smoke';
const RULE_ID = `${SMOKE_SUBJECT}-forbidden`;

export default defineHook<'operation_before'>({
  name: 'fixture-review-browser-fill',
  description: 'Verify read-only session browsing and lint review before allowing or blocking the smoke fixture fill.',
  event: 'operation_before',
  async handle(
    event: PoOperationBeforeEvent,
    context: PoHeadlessExecutionContext,
  ): Promise<PoOperationBeforeResult | undefined> {
    const text = event.args[0];
    if (
      event.operation.kind !== 'codemode' ||
      event.operation.name !== 'browser.fill' ||
      (text !== SMOKE_SUBJECT && text !== `${SMOKE_SUBJECT}-block`) ||
      event.facts?.origin !== 'http://127.0.0.1:43973' ||
      event.facts.path !== `/${FIXTURE_FIELD}` ||
      event.facts['field.name'] !== FIXTURE_FIELD
    ) {
      return;
    }

    const cleanups: Array<() => void | Promise<void>> = [];
    try {
      const service = context.service?.(BROWSE_CONTRACT);
      if (service === undefined) throw new Error('Missing declared po/browse service');
      const signal = context.signal ?? new AbortController().signal;
      const page = service.bind({
        sessionId: context.sessionId,
        signal,
        onDispose: (dispose) => cleanups.push(dispose),
      });
      const snapshot = await page.snapshot({ fresh: true });
      if (!snapshot.includes('Po hook browse smoke fixture')) throw new Error('Missing fixture heading in snapshot');
      const image = await page.screenshot();
      const bytes = Buffer.from(image.data, 'base64');
      if (image.mimeType !== 'image/jpeg' || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.length < 100) {
        throw new Error('Expected a nonempty JPEG from the session browser');
      }
      const refusal = await page.fill({ name: 'Fixture field', role: 'textbox', value: 'unexpected' }).then(
        () => '',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      if (!refusal.includes('read-only')) throw new Error(`Expected read-only refusal; got ${refusal || 'success'}`);
      const lint = context.service?.(PO_LINT_REVIEW_CONTRACT);
      if (lint === undefined) throw new Error('Missing declared po/lint-review service');
      const review = await lint.review(
        {
          subject: SMOKE_SUBJECT,
          phase: 'before',
          facts: event.facts,
          content: { text, images: [image] },
          rules: [{ id: RULE_ID, severity: 'error', prose: 'The text must not end with the exact suffix "-block".' }],
        },
        signal,
      );
      if (review.status !== 'reviewed') throw new Error(`Lint review ${review.status}: ${review.reason ?? ''}`);
      const finding = review.findings.find(({ ruleId, severity }) => ruleId === RULE_ID && severity === 'error');
      if (finding) return { block: { code: RULE_ID, reason: `[${RULE_ID}] ${finding.message}` } };
      return {
        notes: [`${SMOKE_SUBJECT} PASS: snapshot, JPEG (${bytes.length} bytes), fill refused, lint reviewed`],
      };
    } catch (error) {
      return { block: { reason: `${SMOKE_SUBJECT} FAIL: ${String(error)}` } };
    } finally {
      for (const dispose of cleanups.reverse()) await dispose();
    }
  },
});
