import { sessionStoreFor, setActiveSession, useToolPrompt } from '@agimon-ai/po-web-dashboard';
// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';

it('does not re-render its reader for transcript changes while no dialog is open', () => {
  setActiveSession('prompt-session');
  const store = sessionStoreFor('prompt-session');
  let renders = 0;
  const { result } = renderHook(() => {
    renders += 1;
    return useToolPrompt();
  });
  const before = renders;
  act(() => store.setState((state) => ({ ...state, entries: [...state.entries], statuses: { ...state.statuses } })));
  expect(renders).toBe(before);
  expect(result.current).toBeNull();
});
