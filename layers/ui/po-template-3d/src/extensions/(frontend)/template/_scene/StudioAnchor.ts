import { createContext } from 'react';

export interface ActorAnchor {
  x: number;
  y: number;
  size: number;
  width: number;
  height: number;
}

export const StudioAnchor = createContext<ActorAnchor | null>(null);
