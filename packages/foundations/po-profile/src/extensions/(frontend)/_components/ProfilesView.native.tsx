import { useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Button,
  ChevronRightIcon,
  fontOf,
  ListRow,
  LockIcon,
  Panel,
  PanelHeader,
  SectionLabel,
} from '@agimon-ai/po-native-components';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import {
  profileFacts,
  type ProfileDefault,
  type ProfileOverview,
  type ProfileRow,
  type ProfilesViewProps,
  type ProfileTileProps,
} from './profileViewTypes';

function isDefaultProfile(profile: ProfileRow, defaultProfile?: ProfileDefault): boolean {
  if (!defaultProfile) return false;
  return defaultProfile.name !== undefined
    ? defaultProfile.name === profile.name
    : defaultProfile.displayName === profile.displayName;
}

function ProfileIdentity({ profile }: { profile: ProfileRow }) {
  return (
    <>
      <AgentAvatar name={profile.displayName} seed={profile.name} image={profile.icon} />
      <View style={styles.identity}>
        <Text style={styles.name}>{profile.displayName}</Text>
        {profile.role ? <Text style={styles.dim}>{profile.role}</Text> : null}
      </View>
    </>
  );
}

function ProfileDetail({
  profile,
  isDefault,
  editActions,
}: {
  profile: ProfileOverview;
  isDefault: boolean;
  editActions?: ProfilesViewProps['editActions'];
}) {
  const t = useT();
  const facts = profileFacts(profile, t).filter(([, value]) => value !== undefined);
  const showPersona = Boolean(profile.persona?.length || editActions?.persona);
  const showFacts = Boolean(facts.length || editActions?.settings);
  return (
    <View style={styles.content}>
      <Panel>
        <View style={styles.hero}>
          <AgentAvatar name={profile.displayName} seed={profile.name} image={profile.icon} />
          <View style={styles.heroText}>
            <Text accessibilityRole="header" style={styles.detailTitle}>
              {profile.displayName}
            </Text>
            {profile.role ? <Text style={styles.dim}>{profile.role}</Text> : null}
            {profile.contact ? <Text style={styles.dim}>{profile.contact}</Text> : null}
            <View style={styles.badges}>
              {isDefault ? <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge> : null}
              <Badge>{profile.source}</Badge>
            </View>
          </View>
          {editActions?.identity ? (
            <Button variant="outline" size="sm" onPress={editActions.identity}>
              {t('profile.ui.editIdentity', 'Edit identity')}
            </Button>
          ) : null}
        </View>
        {profile.readOnlyReason ? (
          <View style={styles.readOnly}>
            <LockIcon size={14} color="dim" />
            <Text style={styles.readOnlyText}>{profile.readOnlyReason}</Text>
          </View>
        ) : null}
      </Panel>
      {showPersona ? (
        <Panel>
          <PanelHeader style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{t('profile.ui.persona', 'Persona')}</Text>
            {editActions?.persona ? (
              <Button variant="outline" size="sm" onPress={editActions.persona}>
                {t('profile.ui.editPersona', 'Edit persona')}
              </Button>
            ) : null}
          </PanelHeader>
          {profile.persona?.length ? (
            profile.persona.map(({ file, text }) => (
              <View key={file} style={[styles.fact, styles.divider]}>
                <Text style={styles.file}>{file}</Text>
                <Text style={styles.body}>{text}</Text>
              </View>
            ))
          ) : (
            <View style={[styles.fact, styles.divider]}>
              <Text style={styles.dim}>{t('profile.ui.noPersonaInstructionsYet', 'No persona instructions yet.')}</Text>
            </View>
          )}
        </Panel>
      ) : null}
      {profile.playbook || editActions?.playbook ? (
        <Panel>
          <PanelHeader style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{t('profile.ui.playbook', 'Playbook')}</Text>
            {editActions?.playbook ? (
              <Button variant="outline" size="sm" onPress={editActions.playbook}>
                {t('profile.ui.editPlaybook', 'Edit playbook')}
              </Button>
            ) : null}
          </PanelHeader>
          <View style={[styles.fact, styles.divider]}>
            <Text style={styles.body}>
              {profile.playbook || t('profile.ui.noPlaybookInstructionsYet', 'No playbook instructions yet.')}
            </Text>
          </View>
        </Panel>
      ) : null}
      {showFacts ? (
        <Panel>
          <PanelHeader style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{t('profile.ui.startsWith', 'Starts with')}</Text>
            {editActions?.settings ? (
              <Button variant="outline" size="sm" onPress={editActions.settings}>
                {t('profile.ui.editStartSettings', 'Edit start settings')}
              </Button>
            ) : null}
          </PanelHeader>
          {facts.length ? (
            facts.map(([label, value]) => (
              <View key={label} style={[styles.factRow, styles.divider]}>
                <Text style={[styles.dim, styles.factLabel]}>{label}</Text>
                <View style={styles.factValue}>
                  {label === t('profile.fact.checkins', 'Check-ins') ? (
                    <Badge tone="magenta">{value}</Badge>
                  ) : (
                    <Text style={styles.body}>{value}</Text>
                  )}
                </View>
              </View>
            ))
          ) : (
            <View style={[styles.fact, styles.divider]}>
              <Text style={styles.dim}>
                {t('profile.ui.usesYourDefaultStartSettings', 'Uses your default start settings.')}
              </Text>
            </View>
          )}
        </Panel>
      ) : null}
    </View>
  );
}

/** Native catalog and About view. Navigation and data are supplied by the caller. */
export function ProfilesView({
  scope,
  selected,
  detailState,
  onRetryDetail,
  onBack,
  profiles,
  defaultProfile,
  unavailable,
  onSelect,
  onRetry,
  onCreate,
  onEditDefault,
  editActions,
  hideTitle,
}: ProfilesViewProps) {
  const t = useT();
  if (selected || detailState) {
    return (
      <View style={styles.content}>
        <Button variant="ghost" size="sm" style={styles.action} onPress={onBack}>
          {t('profile.ui.backToProfiles', 'Back to profiles')}
        </Button>
        {selected ? (
          <ProfileDetail
            profile={selected}
            isDefault={isDefaultProfile(selected, defaultProfile)}
            editActions={editActions}
          />
        ) : (
          <Panel style={styles.stateCard}>
            <Text accessibilityLiveRegion="polite" style={styles.dim}>
              {detailState === 'failed'
                ? t('profile.ui.couldNotLoadThisProfile', 'Could not load this profile.')
                : t('profile.ui.loadingProfile', 'Loading profile…')}
            </Text>
            {detailState === 'failed' && onRetryDetail ? (
              <Button variant="outline" size="sm" style={styles.action} onPress={onRetryDetail}>
                {t('profile.ui.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </Panel>
        )}
      </View>
    );
  }
  return (
    <View style={styles.content}>
      {hideTitle ? null : (
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={styles.title}>
            {t('profile.ui.profiles', 'Profiles')}
          </Text>
          <Text style={styles.dim}>{scope}</Text>
        </View>
      )}
      {defaultProfile ? (
        <View style={styles.group}>
          <SectionLabel>{t('profile.ui.newSessionsStartWith', 'New sessions start with')}</SectionLabel>
          <Panel>
            <ListRow
              title={defaultProfile.displayName}
              description={defaultProfile.source}
              onPress={onEditDefault}
              disclosure={onEditDefault !== undefined}
              accessibilityLabel={
                onEditDefault
                  ? t('profile.ui.changeDefaultProfileDescription', 'Change default profile: {name}, {source}', {
                      name: defaultProfile.displayName,
                      source: defaultProfile.source,
                    })
                  : t('profile.ui.newSessionsProfileDescription', 'New sessions start with {name}, {source}', {
                      name: defaultProfile.displayName,
                      source: defaultProfile.source,
                    })
              }
            />
          </Panel>
        </View>
      ) : null}
      {unavailable ? (
        <View style={styles.notice}>
          <Text accessibilityLiveRegion="polite" style={styles.dim}>
            {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
          </Text>
          {onRetry ? (
            <Button variant="outline" size="sm" style={styles.action} onPress={onRetry}>
              {t('profile.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </View>
      ) : null}
      <View style={styles.group}>
        <SectionLabel>{t('profile.ui.availableProfiles', 'Available profiles')}</SectionLabel>
        {profiles === undefined ? (
          <Panel style={styles.stateCard}>
            <Text accessibilityLiveRegion="polite" style={styles.dim}>
              {t('profile.ui.loadingProfiles', 'Loading profiles…')}
            </Text>
          </Panel>
        ) : profiles.length ? (
          <Panel>
            {profiles.map((profile, index) => (
              <Pressable
                key={profile.name}
                accessibilityRole="button"
                onPress={() => onSelect(profile.name)}
                style={({ pressed }) => [styles.row, index > 0 && styles.divider, pressed && styles.pressed]}
              >
                <ProfileIdentity profile={profile} />
                <Badge>{profile.source}</Badge>
                <ChevronRightIcon size={14} color="faint" />
              </Pressable>
            ))}
          </Panel>
        ) : unavailable ? null : (
          <Panel style={styles.stateCard}>
            <Text style={styles.dim}>
              {t('profile.ui.noProfilesAvailableHereYet', 'No profiles available here yet.')}
            </Text>
          </Panel>
        )}
      </View>
      {onCreate ? (
        <Button variant="primary" size="lg" onPress={onCreate}>
          {t('profile.ui.newProfile', 'New profile')}
        </Button>
      ) : null}
    </View>
  );
}

/** Native dashboard tile body. DashboardTiles owns the title, frame, and outer padding. */
export function ProfileTile({ profiles, defaultProfile, unavailable, onOpen }: ProfileTileProps) {
  const t = useT();
  const defaultShown = Boolean(
    defaultProfile && profiles?.some((profile) => isDefaultProfile(profile, defaultProfile)),
  );
  return (
    <View style={styles.tile}>
      {profiles === undefined ? (
        <Text accessibilityLiveRegion="polite" style={styles.dim}>
          {t('profile.ui.loadingProfiles', 'Loading profiles…')}
        </Text>
      ) : profiles.length ? (
        <View>
          {profiles.map((profile, index) => {
            const showDefault = isDefaultProfile(profile, defaultProfile);
            return (
              <View key={profile.name} style={[styles.tileRow, index > 0 && styles.tileRowDivided]}>
                <ProfileIdentity profile={profile} />
                <View style={styles.badges}>
                  {showDefault ? <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge> : null}
                  <Badge>{profile.source}</Badge>
                </View>
              </View>
            );
          })}
        </View>
      ) : unavailable ? null : (
        <Text style={styles.dim}>{t('profile.ui.noProfilesAvailableHereYet', 'No profiles available here yet.')}</Text>
      )}
      {unavailable ? (
        <Text accessibilityLiveRegion="polite" style={styles.dim}>
          {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
        </Text>
      ) : null}
      {defaultProfile && !defaultShown ? (
        <View style={[styles.tileRow, styles.tileRowDivided]}>
          <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge>
          <View style={styles.identity}>
            <Text style={styles.name}>{defaultProfile.displayName}</Text>
            <Text style={styles.dim}>{defaultProfile.source}</Text>
          </View>
        </View>
      ) : null}
      <Button variant="outline" size="sm" style={styles.action} onPress={onOpen}>
        {t('profile.ui.viewProfiles', 'View profiles')}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing(5) },
  group: { gap: theme.spacing(2) },
  heading: { gap: theme.spacing(1) },
  notice: { gap: theme.spacing(2) },
  action: { alignSelf: 'flex-start' },
  identity: { flex: 1, minWidth: 0, gap: 2 },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    lineHeight: theme.lineHeight['2xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  detailTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  sectionHeader: {
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
  },
  sectionTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  name: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.hi,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  file: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: 48,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  pressed: { backgroundColor: theme.colors['border-soft'] },
  hero: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(3.5),
    padding: theme.spacing(4),
  },
  heroText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  badges: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1.5), paddingTop: 2 },
  readOnly: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.deep,
  },
  readOnlyText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  fact: {
    alignItems: 'flex-start',
    gap: theme.spacing(1),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  factRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: 44,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
  },
  factLabel: { width: 120 },
  factValue: { flex: 1, minWidth: 0, alignItems: 'flex-start' },
  stateCard: { gap: theme.spacing(3), padding: theme.spacing(4) },
  tile: { gap: theme.spacing(3) },
  tileRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), paddingVertical: theme.spacing(2) },
  tileRowDivided: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
}));
