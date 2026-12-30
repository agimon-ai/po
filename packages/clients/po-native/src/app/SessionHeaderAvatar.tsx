import { fontOf } from '@agimon-ai/po-native-components';
import { personaInitials } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { Image, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** Session header avatar image with initials fallback on decode error and recovery on URI change. */
export function SessionHeaderAvatar({ agent, avatarUrl }: { agent: string; avatarUrl?: string }) {
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | undefined>(undefined);
  const showImage = Boolean(avatarUrl && failedAvatarUrl !== avatarUrl);
  return showImage ? (
    <Image
      accessibilityIgnoresInvertColors
      source={{ uri: avatarUrl }}
      style={styles.headerAvatarImage}
      onError={() => setFailedAvatarUrl(avatarUrl)}
    />
  ) : (
    <Text style={styles.headerInitials}>{personaInitials(agent)}</Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  headerAvatarImage: { width: '100%', height: '100%' },
  headerInitials: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: 9,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.green,
  },
}));
