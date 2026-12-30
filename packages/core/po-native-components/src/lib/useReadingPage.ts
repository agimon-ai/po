import { useState } from 'react';

/** Appended streaming content retains reveal state; replacement resets before paint. */
export function useReadingPage(source: string, initialPage = 1) {
  const [state, setState] = useState({ source, page: initialPage, generation: 0 });
  let current = state;
  if (source !== state.source) {
    const append =
      source.startsWith(state.source) ||
      (state.source.startsWith(source) && state.source.slice(source.length).trim() === '');
    current = { source, page: append ? state.page : initialPage, generation: state.generation + (append ? 0 : 1) };
    setState(current);
  }
  return {
    page: current.page,
    generation: current.generation,
    reveal: () => setState((value) => ({ ...value, page: value.page + 1 })),
  };
}
