import { readFileSync } from 'node:fs';

export const helper = () => typeof readFileSync;
