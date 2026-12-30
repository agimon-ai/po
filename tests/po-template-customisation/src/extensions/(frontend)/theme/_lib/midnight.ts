import type { ThemeFile } from '@agimon-ai/po-core/web';

/**
 * Near-black navy with cyan and violet light. Red stays for real failures, as in every Po theme.
 * Every colour is hex, so the phone can derive its palette too. Published as
 * `<pluginId>-midnight`, so it can never shadow a shipped theme.
 */
export const midnight: ThemeFile = {
  label: 'Midnight (dark)',
  scheme: 'dark',
  tokens: {
    bg: '#070a18',
    rail: '#050713',
    panel: '#0d1226',
    deep: '#03040b',
    border: '#232b4d',
    'border-soft': '#161c36',
    hi: '#eef2ff',
    text: '#cdd5f3',
    dim: '#8f9bc4',
    faint: '#8590ba',
    blue: '#7aa2ff',
    green: '#5eead4',
    yellow: '#fcd34d',
    red: '#f87171',
    magenta: '#f472b6',
    violet: '#a78bfa',
    cyan: '#22d3ee',
    orange: '#fb923c',
    teal: '#2dd4bf',
    selected: '#2a2f6b',
  },
};
