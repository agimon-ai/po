import { describe, expect, it } from 'vitest';

import { isBrowserFile, isNativeFile } from '../src/services/browserFile';

const SESSION = 'src/extensions/workspaces/sessions';

describe('isBrowserFile', () => {
  it('reads nothing outside the routing root as browser code', () => {
    expect(isBrowserFile('src/web/components/Panel.tsx')).toBe(false);
    expect(isBrowserFile('src/services/tasks/index.ts')).toBe(false);
    expect(isBrowserFile('tests/web.test.ts')).toBe(false);
  });

  it('accepts the singular routing root alias', () => {
    expect(isBrowserFile('src/extension/workspaces/sessions/(frontend)/tool/task.web.tsx')).toBe(true);
  });

  it('never reads the backend side as browser code', () => {
    expect(isBrowserFile(`${SESSION}/(backend)/tool/task.server.ts`)).toBe(false);
    expect(isBrowserFile(`${SESSION}/(backend)/tool/_lib/taskStore.ts`)).toBe(false);
  });

  it('reads a routed file with no side group as neither side', () => {
    expect(isBrowserFile('src/extensions/server.ts')).toBe(false);
    expect(isBrowserFile(`${SESSION}/(group)/tool/task.ts`)).toBe(false);
  });

  it('reads the whole frontend side as browser code, since the cockpit is its only host', () => {
    expect(isBrowserFile(`${SESSION}/(frontend)/tool/task.web.tsx`)).toBe(true);
    expect(isBrowserFile(`${SESSION}/(frontend)/root.web.ts`)).toBe(true);
    expect(isBrowserFile(`${SESSION}/(frontend)/mode/plan/tool/plan.web.tsx`)).toBe(true);
  });

  it('reads the private folders colocated beside a browser surface as browser code', () => {
    expect(isBrowserFile(`${SESSION}/(frontend)/tool/_components/GrepToolMessage.tsx`)).toBe(true);
    expect(isBrowserFile(`${SESSION}/(frontend)/tool/_lib/grepRenderer.ts`)).toBe(true);
    expect(isBrowserFile(`${SESSION}/(frontend)/fill/_lib/TaskDetailDialog.stories.tsx`)).toBe(true);
  });

  it('reads a private folder at the side root as browser code, having no surface to read', () => {
    expect(isBrowserFile(`${SESSION}/(frontend)/_lib/loopActivitySource.ts`)).toBe(true);
    expect(isBrowserFile('src/extensions/(frontend)/_legacy/index.ts')).toBe(true);
  });

  it('never reads a native file as browser code, since only the native app bundles it', () => {
    expect(isBrowserFile(`${SESSION}/(frontend)/tool/task.native.tsx`)).toBe(false);
    expect(isBrowserFile(`${SESSION}/(frontend)/tool/_lib/TaskToolMessage.native.tsx`)).toBe(false);
    expect(isBrowserFile(`${SESSION}/(frontend)/fill/Tasks.activity.tasks.native.tsx`)).toBe(false);
  });
});

describe('isNativeFile', () => {
  it('reads a frontend file that names the native platform as native code', () => {
    expect(isNativeFile(`${SESSION}/(frontend)/tool/task.native.tsx`)).toBe(true);
    expect(isNativeFile(`${SESSION}/(frontend)/fill/Tasks.activity.tasks.native.tsx`)).toBe(true);
    expect(isNativeFile('src/extension/workspaces/sessions/(frontend)/channel/task-graph.native.ts')).toBe(true);
  });

  it('reads the private helpers and stories colocated beside a native surface as native code', () => {
    expect(isNativeFile(`${SESSION}/(frontend)/tool/_lib/TaskToolMessage.native.tsx`)).toBe(true);
    expect(isNativeFile(`${SESSION}/(frontend)/fill/_lib/TaskDetailSheet.native.stories.tsx`)).toBe(true);
  });

  it('reads web and unsuffixed frontend files as not native, so a shared helper stays browser code', () => {
    expect(isNativeFile(`${SESSION}/(frontend)/tool/task.web.tsx`)).toBe(false);
    expect(isNativeFile(`${SESSION}/(frontend)/fill/_lib/taskStatusTone.ts`)).toBe(false);
  });

  it('reads nothing outside the frontend side as native code', () => {
    expect(isNativeFile(`${SESSION}/(backend)/tool/task.native.ts`)).toBe(false);
    expect(isNativeFile('src/services/native/index.ts')).toBe(false);
    expect(isNativeFile('src/native.native.ts')).toBe(false);
  });
});
