import { describe, expect, it } from 'vitest';

import {
  buildCodeReviewView,
  buildReviewerSnapshot,
  codeFindingFingerprint,
  requestMessage,
  reviewNotice,
} from '../../src/services/codeReviewView';
import type { ReviewFile } from '../../src/services/reviewState/type';

const relative = (file: string) => file.slice('/repo/'.length);
const digest = async (text: string) => text;

const file = (name: string, status: ReviewFile['status'], boundaryName?: string): ReviewFile => ({
  path: `/repo/${name}`,
  configRoot: '/repo',
  boundaryId: boundaryName ? `/repo/${boundaryName}` : `/repo/${name}`,
  ...(boundaryName ? { boundaryName } : {}),
  contentHash: name,
  status,
  generation: 1,
  configFingerprint: 'f',
});

describe('the review view boundaries', () => {
  it('groups files outside every boundary into one row instead of one per file', async () => {
    const view = await buildCodeReviewView({
      relative,
      digest,
      reviewerAvailable: true,
      status: {
        files: [
          file('a.ts', 'pending', 'A'),
          file('x.ts', 'pending'),
          file('y.ts', 'pending'),
          file('z.ts', 'reviewing'),
        ],
      },
      findings: [],
      requested: new Set(),
      readLines: async () => undefined,
    });
    expect(view.waiting).toEqual([
      { boundary: 'A', files: 1 },
      { boundary: 'Unassigned', files: 2 },
    ]);
    expect(view.reviewing).toEqual([{ boundary: 'Unassigned', files: 1 }]);
  });

  it('keeps a held error visible past 200 sent ones and marks the pause only while one waits', async () => {
    const error = (index: number, delivered: boolean) => ({
      key: `result${index}`,
      delivered,
      result: {
        filesReviewed: ['/repo/a.ts'],
        summary: '',
        violations: [
          {
            file: '/repo/a.ts',
            line: index + 1,
            ruleId: 'no-any-type',
            severity: 'error' as const,
            message: `E${index}`,
          },
        ],
      },
    });
    const input = {
      relative,
      digest,
      reviewerAvailable: true,
      followUpsPaused: true,
      status: { files: [] },
      findings: [...Array.from({ length: 200 }, (_, index) => error(index, true)), error(200, false)],
      requested: new Set<string>(),
      readLines: async () => undefined,
    };
    const view = await buildCodeReviewView(input);
    expect(view.findings).toHaveLength(200);
    expect(view.findings[0]).toMatchObject({
      message: 'E200',
      delivery: 'queued',
      fingerprint: codeFindingFingerprint({ path: 'a.ts', ruleId: 'no-any-type', message: 'E200' }),
    });
    expect(view.followUpsPaused).toBe(true);
    const settled = await buildCodeReviewView({ ...input, findings: input.findings.slice(0, 200) });
    expect(settled.followUpsPaused).toBeUndefined();
  });
});

it('translates transcript chrome but never model instructions or finding text', () => {
  const zh = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => {
    const messages: Record<string, string> = {
      'lint.notice.fixFindings': '你已请 Po 修复 {count} 个问题',
      'lint.notice.updateRules': '你已请 Po 更新 {count} 条规则（{rules}）',
      'lint.notice.codeReview': '代码审查',
      'lint.notice.warningsHeld': '{count} 条警告待你处理',
    };
    return (messages[key] ?? fallback).replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match));
  };
  expect(requestMessage('fix', [], relative).notice).toBe('You asked Po to fix 0 findings');
  expect(requestMessage('fix', [], relative, 'user note', zh)).toMatchObject({
    text: "The person asked you to fix these lint findings:\n\n\nThe person's note:\nuser note",
    notice: '你已请 Po 修复 0 个问题',
  });
  expect(requestMessage('rules', [], relative, undefined, zh).notice).toBe('你已请 Po 更新 0 条规则（）');
  expect(reviewNotice([], 2)).toBe('Code review · 2 warnings for you');
  expect(reviewNotice([], 2, zh)).toBe('代码审查 · 2 条警告待你处理');
});

describe('reviewer snapshot and fingerprints', () => {
  it('keeps the same anchor-checked fingerprint when a line moves and separates different messages when unanchored', () => {
    const movedA = codeFindingFingerprint({
      path: 'src/a.ts',
      ruleId: 'no-any-type',
      anchor: '12#abc',
      message: 'Loose type.',
    });
    const movedB = codeFindingFingerprint({
      path: 'src/a.ts',
      ruleId: 'no-any-type',
      anchor: '25#abc',
      message: 'Loose type.',
    });
    const editedLine = codeFindingFingerprint({
      path: 'src/a.ts',
      ruleId: 'no-any-type',
      anchor: '25#def',
      message: 'Loose type.',
    });
    expect(movedA).toBe(movedB);
    expect(editedLine).not.toBe(movedA);

    const unanchoredA = codeFindingFingerprint({
      path: 'src/a.ts',
      ruleId: 'no-any-type',
      message: 'First error',
    });
    const unanchoredB = codeFindingFingerprint({
      path: 'src/a.ts',
      ruleId: 'no-any-type',
      message: 'Second error',
    });
    expect(unanchoredA).not.toBe(unanchoredB);
  });

  it('maps errors to blocking/auto, warnings to advisory/held, and computes reviewer states', () => {
    const base = {
      reviewer: 'available' as const,
      reviewing: [],
      waiting: [],
      reviewed: 1,
      failed: 0,
      findings: [],
    };
    expect(buildReviewerSnapshot(base, 100)).toMatchObject({
      reviewerId: 'code',
      state: 'clean',
      findings: [],
      updatedAt: 100,
    });
    expect(buildReviewerSnapshot({ ...base, reviewer: 'disabled' }, 100).state).toBe('off');
    expect(buildReviewerSnapshot({ ...base, reviewing: [{ boundary: 'A', files: 1 }] }, 100).state).toBe('checking');

    const snapshot = buildReviewerSnapshot(
      {
        ...base,
        findings: [
          {
            key: 'k1',
            path: 'src/a.ts',
            line: 4,
            anchor: '4#abc',
            ruleId: 'no-any-type',
            severity: 'error',
            message: 'Loose type.',
            delivery: 'sent',
            code: 'export const x: any = 1;',
          },
          {
            key: 'k2',
            path: 'src/b.ts',
            line: 9,
            ruleId: 'prefer-const',
            severity: 'warn',
            message: 'Use const.',
            delivery: 'held',
          },
        ],
      },
      200,
    );
    expect(snapshot.state).toBe('fixing');
    expect(snapshot.findings).toEqual([
      {
        fingerprint: 'src/a.ts:no-any-type#abc',
        severity: 'blocking',
        delivery: 'auto',
        title: 'Loose type.',
        ruleRef: { id: 'no-any-type' },
        evidence: { kind: 'code', path: 'src/a.ts', line: 4, excerpt: 'export const x: any = 1;' },
      },
      {
        fingerprint: codeFindingFingerprint({ path: 'src/b.ts', ruleId: 'prefer-const', message: 'Use const.' }),
        severity: 'advisory',
        delivery: 'held',
        title: 'Use const.',
        ruleRef: { id: 'prefer-const' },
        evidence: { kind: 'code', path: 'src/b.ts', line: 9 },
      },
    ]);
  });
});
