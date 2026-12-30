import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { openArtifact } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsPanel';
import { artifactTabId } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';

describe('opening temporary files', () => {
  it('opens temporary files in the scoped preview even with Author installed', () => {
    const createTab = vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null }));
    const fixture = slotPropsFixture({
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      },
    });
    openArtifact(fixture.props, 'browser/page.png', 'temporary');
    expect(createTab).not.toHaveBeenCalled();
    expect(fixture.actions).toEqual([
      { action: 'openTransientTab', target: `temporary:${artifactTabId('s1', 'browser/page.png')}` },
    ]);
    openArtifact(fixture.props, 'brief.md');
    expect(createTab).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', path: 'artifact:brief.md' });
  });

  it('opens temporary canvas files through Author createCanvasTab when supported', () => {
    const board = { id: 'author-temp-canvas', label: 'Plan map', panel: () => null };
    const createTab = vi.fn();
    const createCanvasTab = vi.fn(({ path }: { path: string }) => (path.endsWith('.canvas.json') ? board : undefined));
    const fixture = slotPropsFixture({
      slotData: {
        'author.open-source': [
          { pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab, createCanvasTab } },
        ],
      },
    });
    openArtifact(fixture.props, 'maps/plan.canvas.json', 'temporary');
    expect(createTab).not.toHaveBeenCalled();
    expect(createCanvasTab).toHaveBeenCalledWith(
      { sessionId: 's1', path: 'temporary:maps/plan.canvas.json' },
      fixture.props.slotData,
    );
    expect(fixture.actions).toEqual([{ action: 'openTransientTab', target: 'author-temp-canvas' }]);
  });

  it('does not open a temporary file without an active session', () => {
    const fixture = slotPropsFixture({ sessionId: null });
    openArtifact(fixture.props, 'notes.md', 'temporary');
    expect(fixture.actions).toEqual([]);
  });
});
