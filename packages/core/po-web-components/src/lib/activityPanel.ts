import { createContext } from 'react';

/** A template owns its Activity panel. A conversation can move a request there without deciding it. */
export const ActivityPanelContext = createContext<{
  sessionId: string | null;
  open: boolean;
  setOpen: (open: boolean) => void;
} | null>(null);
