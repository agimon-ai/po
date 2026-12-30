import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { ReactNode, CSSProperties } from 'react';

export function ComfortPhoneThemes({ children }: { children: ReactNode }) {
  return (
    <div className="grid w-screen gap-3 md:grid-cols-2">
      {(['po-one-light', 'po-nord-dark'] as const).map((id) => {
        const theme = builtinTheme(id);
        return (
          <div
            key={id}
            data-theme={id}
            style={
              {
                ...(theme && themeCssVariables(theme)),
                colorScheme: id === 'po-one-light' ? 'light' : 'dark',
              } as CSSProperties
            }
            className="min-w-0 bg-po-bg text-base text-po-text"
          >
            {children}
          </div>
        );
      })}
    </div>
  );
}
