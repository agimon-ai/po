import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
} from '@agimon-ai/po-web-components';

/** A host settings panel as the workspace page names it: read here, edited on the computer. */
export interface InheritedPanel {
  id: string;
  label: string;
}

/**
 * Host panels seen from a workspace page. They still apply inside the
 * workspace, so they are named in one quiet read-only card with a way back
 * to the computer page, instead of disappearing behind the workspace panels.
 */
export function InheritedHostSettings({
  panels,
  computer,
  onEdit,
}: {
  panels: readonly InheritedPanel[];
  computer: string;
  onEdit: () => void;
}) {
  const t = useT();
  if (panels.length === 0) return null;
  return (
    <SettingsCard data-testid="plugin-inherited-settings">
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>
            {t('webDashboard.plugins.inheritedFrom', 'Inherited from {computer}', { computer })}
          </SettingsRowTitle>
          <SettingsRowDescription>
            {t('webDashboard.plugins.inheritedDetail', '{names} apply to every session on {computer}.', {
              names: panels.map((panel) => panel.label).join(', '),
              computer,
            })}
          </SettingsRowDescription>
        </SettingsRowText>
        <Button variant="outline" size="sm" data-testid="plugin-inherited-edit" onClick={onEdit}>
          {t('webDashboard.plugins.editOn', 'Edit on {computer}', { computer })}
        </Button>
      </SettingsRow>
    </SettingsCard>
  );
}

/** The heading card over the panels that only the workspace holds. */
export function WorkspaceOnlyHeading({ workspace }: { workspace: string }) {
  const t = useT();
  return (
    <SettingsCard data-testid="plugin-workspace-only">
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>{t('webDashboard.plugins.onlyIn', 'Only in {workspace}', { workspace })}</SettingsRowTitle>
          <SettingsRowDescription>
            {t('webDashboard.plugins.onlyInDetail', 'Applies to sessions started inside {workspace}.', { workspace })}
          </SettingsRowDescription>
        </SettingsRowText>
      </SettingsRow>
    </SettingsCard>
  );
}
