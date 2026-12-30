import { useT } from '@agimon-ai/po-core/web';
import { ComposerSettingsSummary } from '@agimon-ai/po-web-dashboard/views';

export function SessionSettingsTrigger(props: { open?: boolean; onToggle?: () => void; caption?: boolean }) {
  const t = useT();
  return (
    <ComposerSettingsSummary {...props} label={t('templateElegant.conversation.sessionSettings', 'Session settings')} />
  );
}
