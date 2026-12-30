import { parsePoApprovalPrompt } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  parseApprovalActivity,
  PINNED_REPORT_CSP,
  type ApprovalEvidencePreview,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import { reportCard } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

// Drive the real viewers with React's state and effects replaced by a slot store, as the other native tests do.
const state: unknown[] = [];
const effects: unknown[][] = [];
let index = 0;
let effectIndex = 0;
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useState(initial: unknown) {
    const slot = index++;
    if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
    return [
      state[slot],
      (next: unknown) => {
        state[slot] = typeof next === 'function' ? (next as (value: unknown) => unknown)(state[slot]) : next;
      },
    ];
  },
  useEffect(effect: () => void, deps: unknown[]) {
    const slot = effectIndex++;
    const previous = effects[slot];
    if (previous && previous.length === deps.length && previous.every((value, i) => Object.is(value, deps[i]))) return;
    effects[slot] = deps;
    effect();
  },
}));
vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, text: string, vars?: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/gu, (_match, name: string) => String(vars?.[name] ?? '')),
}));
vi.mock('react-native', () => ({
  Image: 'Image',
  ScrollView: 'ScrollView',
  View: 'View',
  Text: 'Text',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 }),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries(
    [
      'ArrowUpRightIcon',
      'Badge',
      'Button',
      'ChevronLeftIcon',
      'ChevronRightIcon',
      'EmptyState',
      'FilePreview',
      'FolderIcon',
      'InfoStrip',
      'LoadingState',
      'Sheet',
      'SheetContent',
      'SheetFooter',
      'ShieldIcon',
    ]
      .map((name) => [name, name] as [string, unknown])
      .concat([['fontOf', () => 'sans']]),
  ),
);
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native', () => ({
  readApprovalEvidence: vi.fn(),
}));

type Node = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  // Keep function components in the list too, so a test can read the props a view received.
  if (typeof node.type === 'function') return [node, ...nodes((node.type as (props: unknown) => unknown)(node.props))];
  return [node, ...nodes(node.props.children)];
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const [card] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
  ApprovalCardWire,
];
const threeFiles: ApprovalCardWire = { ...card, artifacts: card.artifacts!.slice(0, 3) };

function preview(path: string, overrides: Partial<Extract<ApprovalEvidencePreview, { ok: true }>> = {}) {
  return {
    ok: true as const,
    label: path.split('/').pop()!,
    path,
    sha256: 'ab'.repeat(32),
    sizeBytes: 10,
    mimeType: 'text/plain',
    encoding: 'utf8' as const,
    content: 'content of ' + path,
    truncated: false,
    ...overrides,
  };
}

beforeEach(() => {
  state.length = 0;
  effects.length = 0;
});

describe('ApprovalEvidenceModal', () => {
  async function mount(read: ReturnType<typeof vi.fn>, startPath: string, target = threeFiles) {
    const { ApprovalEvidenceModal } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalEvidenceModal.native');
    const onClose = vi.fn();
    const render = () => {
      index = 0;
      effectIndex = 0;
      return nodes(ApprovalEvidenceModal({ sessionId: 'host/s1', card: target, startPath, onClose, read } as never));
    };
    return { render, onClose };
  }
  const byTestId = (view: Node[], id: string) => view.find((node) => node.props.testID === id)?.props;

  it('navigates 1 of 3 to 3 of 3, reading each evidence pin by path', async () => {
    const read = vi.fn(async (_s: string, _id: string, _rev: number, pinIndex: number) =>
      preview(threeFiles.pinnedArtifacts!.find((pin) => pin.pinIndex === pinIndex)!.path),
    );
    const { render, onClose } = await mount(read, 'evidence/checks.log');
    let view = render();
    expect(byTestId(view, 'approval-evidence-position')?.children).toBe('1 of 3');
    await settle();
    view = render();
    expect(read).toHaveBeenLastCalledWith('host/s1', card.id, card.revision, 1);
    expect(view.find((node) => node.props.body !== undefined)?.props.body).toMatchObject({
      kind: 'ready',
      content: 'content of evidence/checks.log',
    });
    expect(byTestId(view, 'approval-evidence-previous')?.disabled).toBe(true);
    (byTestId(view, 'approval-evidence-next')!.onPress as () => void)();
    view = render();
    expect(byTestId(view, 'approval-evidence-position')?.children).toBe('2 of 3');
    expect(read).toHaveBeenLastCalledWith('host/s1', card.id, card.revision, 2);
    (byTestId(view, 'approval-evidence-next')!.onPress as () => void)();
    view = render();
    expect(byTestId(view, 'approval-evidence-position')?.children).toBe('3 of 3');
    expect(read).toHaveBeenLastCalledWith('host/s1', card.id, card.revision, 3);
    expect(byTestId(view, 'approval-evidence-next')?.disabled).toBe(true);
    // The Back action sits in the sheet's pinned footer.
    const footer = nodes(view.find((node) => node.type === 'SheetContent')!.props.footer);
    (byTestId(footer, 'approval-evidence-back')!.onPress as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows a failed snapshot with Retry, then the file once a retry succeeds', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: 'Computer offline' })
      .mockResolvedValue(
        preview('evidence/startup.png', { mimeType: 'image/png', encoding: 'base64', content: 'AAAA' }),
      );
    const { render } = await mount(read, 'evidence/startup.png');
    render();
    await settle();
    let view = render();
    const failed = view.find((node) => (node.props.body as { kind?: string } | undefined)?.kind === 'failed')!;
    expect(failed.props.body).toEqual({ kind: 'failed', message: 'Computer offline' });
    (failed.props.onRetry as () => void)();
    render();
    await settle();
    view = render();
    expect(read).toHaveBeenCalledTimes(2);
    // Images sit in a zoomable scroll view.
    const zoom = view.find((node) => node.props.testID === 'evidence-image-zoom');
    expect(zoom?.props).toMatchObject({ maximumZoomScale: 4, minimumZoomScale: 1 });
  });

  it('renders HTML evidence under the scriptless report policy', async () => {
    const read = vi.fn(async () =>
      preview('evidence/page.html', { mimeType: 'text/html', content: '<p>hello</p><script>x()</script>' }),
    );
    const target = {
      ...threeFiles,
      artifacts: [{ path: 'evidence/page.html', label: 'page.html' }],
      pinnedArtifacts: [{ ...threeFiles.pinnedArtifacts![1]!, path: 'evidence/page.html', pinIndex: 1 }],
    };
    const { render } = await mount(read, 'evidence/page.html', target);
    render();
    await settle();
    const view = render();
    const body = view.find((node) => (node.props.body as { kind?: string } | undefined)?.kind === 'ready')!.props
      .body as { content: string };
    expect(body.content).toContain(PINNED_REPORT_CSP);
    expect(view.some((node) => node.props.testID === 'approval-evidence-position')).toBe(false);
  });
});

describe('ApprovalReportSheet', () => {
  async function mount(read: ReturnType<typeof vi.fn>, target: ApprovalCardWire = card) {
    const { ApprovalReportSheet } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalReportSheet.native');
    const renderFilePreview = vi.fn(() => 'html');
    const render = () => {
      index = 0;
      effectIndex = 0;
      return nodes(
        ApprovalReportSheet({ sessionId: 'host/s1', card: target, onClose: vi.fn(), read, renderFilePreview } as never),
      );
    };
    return { render, renderFilePreview };
  }
  const reportBody = (view: Node[]) =>
    view.find((node) => node.props.body !== undefined && 'title' in node.props)?.props.body as Record<string, unknown>;

  it('reads the report pin whole, inlines its pinned assets and warns about omitted images', async () => {
    const target: ApprovalCardWire = {
      ...card,
      pinnedArtifacts: [
        ...card.pinnedArtifacts!,
        {
          ...card.pinnedArtifacts![1]!,
          pinIndex: 9,
          path: 'reports/report.css',
          label: 'report.css',
          role: 'evidence',
        },
      ],
    };
    const read = vi.fn(
      async (_s: string, _id: string, _rev: number, pinIndex: number, options?: { full?: boolean }) => {
        if (pinIndex === 0)
          return preview('reports/release-v1.3.html', {
            mimeType: 'text/html',
            content: '<link rel="stylesheet" href="report.css"><img src="evidence/startup.png">',
          });
        if (pinIndex === 9) return preview('reports/report.css', { mimeType: 'text/css', content: 'body{color:red}' });
        if (pinIndex === 2)
          return preview('evidence/startup.png', {
            mimeType: 'image/png',
            encoding: 'base64',
            content: 'A'.repeat(4_000_000),
          });
        return preview('x', { truncated: !options?.full });
      },
    );
    const { render } = await mount(read, target);
    expect(reportBody(render())).toEqual({ kind: 'loading' });
    await settle();
    await settle();
    const body = reportBody(render()) as { kind: string; html: string; omittedImages: string[] };
    expect(read).toHaveBeenCalledWith('host/s1', card.id, card.revision, 0, { full: true });
    expect(body.kind).toBe('ready');
    expect(body.html).toContain(PINNED_REPORT_CSP);
    expect(body.html).toContain('body{color:red}');
    expect(body.omittedImages).toEqual(['evidence/startup.png']);
  });

  it('says a report is too large, and offers Retry after a failure', async () => {
    const tooLarge = vi.fn(async () => ({ ok: false, message: 'Too large', code: 'too_large' }));
    const first = await mount(tooLarge);
    first.render();
    await settle();
    expect(reportBody(first.render())).toEqual({ kind: 'too_large' });

    state.length = 0;
    effects.length = 0;
    const failing = vi.fn(async () => ({ ok: false, message: 'Offline' }));
    const second = await mount(failing);
    second.render();
    await settle();
    const view = second.render();
    expect(reportBody(view)).toEqual({ kind: 'failed', message: 'Offline' });
    const retry = view.find((node) => typeof node.props.onRetry === 'function')!.props.onRetry as () => void;
    retry();
    second.render();
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('explains a report that was never pinned', async () => {
    const read = vi.fn();
    const { render } = await mount(read, {
      ...card,
      pinnedArtifacts: card.pinnedArtifacts!.filter((pin) => pin.role !== 'report'),
    });
    render();
    await settle();
    expect(reportBody(render())).toEqual({ kind: 'failed', message: 'This report was not saved with the request.' });
    expect(read).not.toHaveBeenCalled();
  });
});
