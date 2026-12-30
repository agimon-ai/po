import { describe, expect, it } from 'vitest';

import { PO_APPROVAL_REPORT_MAX_BYTES, parsePoApprovalPrompt } from '../../src/schemas/approvalPrompt';

const base = {
  id: 'approval-1',
  toolCallId: 'call-1',
  operation: { kind: 'tool', name: 'demo' },
  requirement: 'human',
  title: 'Send the report',
  summary: 'Review before sending.',
};

describe('parsePoApprovalPrompt report and folder', () => {
  it('exports the report byte cap', () => {
    expect(PO_APPROVAL_REPORT_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it.each(['report.html', 'out/Summary.HTM', 'a/b/report.htm'])('accepts %s as a report', (path) => {
    const prompt = parsePoApprovalPrompt({ ...base, report: { path, label: 'Report' } });
    expect(prompt?.report).toEqual({ path, label: 'Report' });
  });

  it.each([
    'report.txt',
    'host/report.html',
    '../report.html',
    'a/../report.html',
    'https://x.test/report.html',
    '/abs/report.html',
    'report.html.txt',
  ])('rejects %s as a report', (path) => {
    expect(parsePoApprovalPrompt({ ...base, report: { path, label: 'Report' } })).toBeUndefined();
  });

  it('accepts a valid artifact folder and rejects others', () => {
    expect(
      parsePoApprovalPrompt({ ...base, artifactFolder: 'approvals/2025-01-01-send-abcd1234' })?.artifactFolder,
    ).toBe('approvals/2025-01-01-send-abcd1234');
    for (const artifactFolder of ['approvals/../x', 'other/x', 'approvals/Upper', 'approvals/', 'approvals/a/b']) {
      expect(parsePoApprovalPrompt({ ...base, artifactFolder })).toBeUndefined();
    }
  });

  it('keeps the report separate from the artifacts cap', () => {
    const artifacts = Array.from({ length: 8 }, (_, index) => ({ path: `f${index}.png`, label: 'File' }));
    const prompt = parsePoApprovalPrompt({ ...base, artifacts, report: { path: 'r.html', label: 'Report' } });
    expect(prompt?.artifacts).toHaveLength(8);
    expect(prompt?.report?.path).toBe('r.html');
  });

  it('omits report and folder when absent', () => {
    const prompt = parsePoApprovalPrompt(base);
    expect(prompt && 'report' in prompt).toBe(false);
    expect(prompt && 'artifactFolder' in prompt).toBe(false);
  });
});
