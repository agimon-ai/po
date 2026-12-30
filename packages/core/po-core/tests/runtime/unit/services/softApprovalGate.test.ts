import { describe, expect, it, vi } from 'vitest';

import type { PoApprovalPolicy, PoApprovalService } from '../../../../src/schemas/approval';
import { gateApproval } from '../../../../src/services/approvalGate';

describe('gateApproval retired and unknown policy compatibility', () => {
  it('passes through genuinely absent policy with zero approval submissions', async () => {
    const submit = vi.fn(async () => ({ id: 'should-not-run' }));
    const service: PoApprovalService = {
      submit,
      registerExecutor: () => () => {},
    };
    const result = await gateApproval({
      policy: undefined,
      operation: { kind: 'tool', name: 'docs.read' },
      input: { path: 'docs/index.md' },
      arguments: { path: 'docs/index.md' },
      sessionId: 'sess-1',
      toolCallId: 'tc-no-policy',
      service,
    });
    expect(result).toEqual({ ok: true });
    expect(submit).not.toHaveBeenCalled();
  });

  it('fails closed for legacy plugins declaring retired soft-or-human policy (direct tool and codemode)', async () => {
    const submit = vi.fn(async () => ({ id: 'should-not-run' }));
    const service: PoApprovalService = {
      submit,
      registerExecutor: () => () => {},
    };
    const retiredPolicy = {
      requirement: 'soft-or-human',
      describe: () => ({ title: 'Publish docs', summary: 'Publish docs/index.md' }),
    } as unknown as PoApprovalPolicy;

    for (const kind of ['tool', 'codemode'] as const) {
      const result = await gateApproval({
        policy: retiredPolicy,
        operation: { kind, name: 'docs.publish' },
        input: { path: 'docs/index.md' },
        arguments: kind === 'codemode' ? [{ path: 'docs/index.md' }] : { path: 'docs/index.md' },
        ...(kind === 'codemode' ? { argumentFormat: 'positional' as const } : {}),
        sessionId: 'sess-1',
        toolCallId: `tc-${kind}`,
        service,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.pending).toBeUndefined();
        expect(result.reason).toContain("retired approval policy 'soft-or-human'");
      }
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it('fails closed for unrecognized policy requirements', async () => {
    const submit = vi.fn(async () => ({ id: 'should-not-run' }));
    const service: PoApprovalService = {
      submit,
      registerExecutor: () => () => {},
    };
    const unknownPolicy = {
      requirement: 'auto-magic',
      describe: () => ({ title: 'Unknown', summary: 'Unknown' }),
    } as unknown as PoApprovalPolicy;

    const result = await gateApproval({
      policy: unknownPolicy,
      operation: { kind: 'tool', name: 'custom.op' },
      input: {},
      arguments: {},
      sessionId: 'sess-1',
      toolCallId: 'tc-unknown',
      service,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.pending).toBeUndefined();
      expect(result.reason).toContain("unsupported approval policy 'auto-magic'");
    }
    expect(submit).not.toHaveBeenCalled();
  });
});
