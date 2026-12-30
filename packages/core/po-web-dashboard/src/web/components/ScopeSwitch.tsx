import { useT } from '@agimon-ai/po-core/web';
import { Button, cn } from '@agimon-ai/po-web-components';

import type { PluginScope } from '../../types/plugins';

export interface ScopeSwitchProps {
  scope: PluginScope;
  scopes: readonly PluginScope[];
  onScopeChange: (scope: PluginScope) => void;
  destination?: string;
}

/** Host or workspace: where changes land. Shown only when a workspace is selected. */
export function ScopeSwitch({ scope, scopes, onScopeChange, destination }: ScopeSwitchProps) {
  const t = useT();
  if (scopes.length <= 1 && !destination) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      {scopes.length > 1 ? (
        <div
          role="group"
          aria-label={t('webDashboard.plugins.scope.viewing', 'Viewing')}
          className="inline-flex flex-wrap items-center gap-1 text-sm text-po-dim"
        >
          <span className="mr-1">{t('webDashboard.plugins.scope.viewing', 'Viewing')}</span>
          {scopes.map((option) => {
            const active = option.kind === scope.kind && option.label === scope.label;
            return (
              <Button
                key={`${option.kind}:${option.label}`}
                size="sm"
                variant={active ? 'subtle' : 'ghost'}
                aria-pressed={active}
                className={cn('min-h-11 h-auto whitespace-normal wrap-anywhere', active && 'font-semibold text-po-hi')}
                onClick={() => onScopeChange(option)}
              >
                {option.label}
              </Button>
            );
          })}
        </div>
      ) : null}
      {destination ? (
        <span className="text-sm text-po-dim">
          {t('webDashboard.plugins.newPlugins', 'New plugins: {destination}', { destination })}
        </span>
      ) : null}
    </div>
  );
}
