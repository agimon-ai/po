import { useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  agentInitials,
  Badge,
  Button,
  ChevronRightIcon,
  Dot,
  EmptyState,
  fontOf,
  LockIcon,
  UserIcon,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import type { SocialProfileItem } from './profileSocialTypes';

export function ProfileFace({
  profile,
  size = 'hero',
  selected = false,
}: {
  profile: Pick<SocialProfileItem, 'displayName' | 'avatarTint' | 'activeState' | 'readOnlyReason' | 'icon'>;
  size?: 'strip' | 'hero';
  selected?: boolean;
}) {
  const [failedIcon, setFailedIcon] = useState<string | undefined>(undefined);
  const showImage = Boolean(profile.icon && failedIcon !== profile.icon);
  const side = size === 'hero' ? 60 : 46;
  return (
    <View style={styles.faceWrap}>
      <View
        style={[
          styles.faceCircle(profile.avatarTint, side),
          size === 'hero' ? styles.faceHeroRing : selected ? styles.faceSelectedRing : styles.faceIdleRing,
        ]}
      >
        {showImage ? (
          // The catalog bounds icons to inline data: URLs, so this never reaches a host.
          <Image
            accessibilityIgnoresInvertColors
            source={{ uri: profile.icon }}
            style={styles.faceImage}
            onError={() => setFailedIcon(profile.icon)}
          />
        ) : (
          <Text style={size === 'hero' ? styles.faceInitialsHero : styles.faceInitialsStrip}>
            {agentInitials(profile.displayName)}
          </Text>
        )}
      </View>
      {profile.activeState === 'running' ? <Dot tone="green" size="md" pulse style={styles.liveDot} /> : null}
      {profile.readOnlyReason ? (
        <View style={styles.lockBadge}>
          <LockIcon size={10} color="dim" />
        </View>
      ) : null}
    </View>
  );
}

export type ProfileTileRowItem = SocialProfileItem & {
  key?: string;
  hostId?: string;
  hostLabel?: string;
  isDefault?: boolean;
};

/** A dashboard tile body. The dashboard owns the title and frame. */
export function ProfileTileRows({
  profiles,
  defaultName,
  unavailable = false,
  unavailableHosts,
  onOpen,
  onOpenAll,
}: {
  profiles: readonly ProfileTileRowItem[] | undefined;
  defaultName?: string;
  unavailable?: boolean;
  unavailableHosts?: string;
  onOpen?: (name: string, hostId?: string) => void;
  onOpenAll?: () => void;
}) {
  const t = useT();
  // While empty, the card's own action opens Profiles, so the footer button would repeat it.
  const empty = profiles?.length === 0 && !unavailable;
  return (
    <View style={styles.stack}>
      {profiles === undefined ? (
        <Text style={styles.dimText}>{t('profile.ui.loadingProfiles', 'Loading profiles…')}</Text>
      ) : profiles.length ? (
        profiles.map((profile, index) => {
          const baseSubtitle = profile.activeSummary ?? profile.source;
          const subtitle = profile.hostLabel ? `${profile.hostLabel} · ${baseSubtitle}` : baseSubtitle;
          const isDefault = profile.isDefault ?? profile.name === defaultName;
          return (
            <Pressable
              key={profile.key ?? profile.name}
              accessibilityRole="button"
              disabled={!onOpen}
              onPress={() => onOpen?.(profile.name, profile.hostId)}
              style={[styles.tileRow, index > 0 && styles.dividerTop]}
            >
              <AgentAvatar
                name={profile.displayName}
                seed={profile.name}
                image={profile.icon}
                state={profile.activeState}
              />
              <View style={styles.flexOne}>
                <Text style={styles.strongText}>{profile.displayName}</Text>
                <Text style={styles.dimText}>{subtitle}</Text>
              </View>
              {isDefault ? (
                <Badge tone="green" size="xs">
                  {t('profile.ui.default', 'Default')}
                </Badge>
              ) : null}
              {onOpen ? <ChevronRightIcon size={16} color="faint" /> : null}
            </Pressable>
          );
        })
      ) : unavailable ? null : (
        <EmptyState
          size="compact"
          surface="plain"
          icon={<UserIcon size={16} />}
          title={t('profile.ui.noProfilesYet', 'No profiles yet')}
          description={t(
            'profile.ui.profilesGivePoANameARoutineAndMemory',
            'Profiles give Po a name, a routine and memory. Create one on the Profiles page.',
          )}
          action={onOpenAll ? { label: t('profile.ui.openProfiles', 'Open Profiles'), onAction: onOpenAll } : undefined}
        />
      )}
      {unavailable ? (
        <Text style={styles.dimText}>
          {unavailableHosts
            ? t('profile.ui.profilesUnavailableOnHosts', 'Some profiles are unavailable on {hosts}.', {
                hosts: unavailableHosts,
              })
            : t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
        </Text>
      ) : null}
      {onOpenAll && !empty ? (
        <Button variant="outline" size="md" onPress={onOpenAll}>
          {t('profile.ui.allProfiles', 'All profiles')}
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: {
    gap: theme.spacing(3.5),
  },
  flexOne: {
    flex: 1,
    minWidth: 0,
  },
  faceWrap: {
    position: 'relative',
    flexShrink: 0,
  },
  faceCircle: (tint: SocialProfileItem['avatarTint'], side: number) => ({
    width: side,
    height: side,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors[`tint-${tint}`],
  }),
  faceImage: {
    width: '100%',
    height: '100%',
    borderRadius: theme.borderRadius.full,
  },
  faceHeroRing: {
    borderWidth: 3,
    borderColor: theme.colors.panel,
  },
  faceSelectedRing: {
    borderWidth: 2,
    borderColor: theme.colors.green,
  },
  faceIdleRing: {
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  faceInitialsHero: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  faceInitialsStrip: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  liveDot: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    borderWidth: 2,
    borderColor: theme.colors.panel,
  },
  lockBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.panel,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    alignItems: 'center',
    justifyContent: 'center',
  },
  strongText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  dimText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  dividerTop: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
    paddingTop: theme.spacing(3),
  },
  tileRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
}));
