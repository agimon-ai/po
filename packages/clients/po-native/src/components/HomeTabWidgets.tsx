import { useT, type HomeTabView, type HomeWidgetContent } from '@agimon-ai/po-core/native';
import { AgentAvatar, fontOf, ListRow, Progress, SparklesIcon } from '@agimon-ai/po-native-components';
import { homeWidgetTime } from '@agimon-ai/po-web-dashboard/core';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { DashboardTiles } from './DashboardTiles';

function Content({ content }: { content: HomeWidgetContent }) {
  switch (content.type) {
    case 'text':
      return <Text style={styles.text}>{content.text}</Text>;
    case 'list':
      return (
        <View>
          {content.rows.map((row, index) => (
            <ListRow
              key={index}
              style={styles.row}
              {...(row.agent === undefined ? {} : { leading: <AgentAvatar name={row.agent} size="sm" /> })}
              title={row.title}
              description={row.detail}
              trailing={row.at === undefined ? undefined : <Text style={styles.quiet}>{row.at}</Text>}
            />
          ))}
        </View>
      );
    case 'progress':
      return (
        <>
          <Text style={styles.figure}>{content.label}</Text>
          <Progress label={content.label} value={content.percent} max={100} />
        </>
      );
    case 'stats':
      return (
        <View style={styles.stats}>
          {content.stats.map((stat, index) => (
            <View key={index} style={styles.stat} accessible accessibilityLabel={`${stat.label}: ${stat.value}`}>
              <Text style={styles.figure}>{stat.value}</Text>
              <Text style={styles.quiet}>{stat.label}</Text>
            </View>
          ))}
        </View>
      );
  }
}

/** One tab an assistant filled. Each widget says who wrote it and when, so old content is visible. */
export function HomeTabWidgets({ tab }: { tab: HomeTabView }) {
  const t = useT();
  if (tab.widgets.length === 0)
    return (
      <View style={styles.empty}>
        <SparklesIcon size={24} color="dim" />
        <Text style={styles.emptyTitle}>
          {t('native.home.tabs.emptyTitle', 'Nothing in {tab} yet', { tab: tab.title })}
        </Text>
        <Text style={[styles.quiet, styles.centered]}>
          {t('native.home.tabs.emptyDescription', 'Tell Po what you want to see here and it will fill this tab.')}
        </Text>
      </View>
    );
  return (
    <DashboardTiles
      tiles={tab.widgets.map(({ id, title, content, updatedAt, updatedBy }) => ({
        key: id,
        title,
        size: 'wide' as const,
        body: (
          <View style={styles.filled}>
            <Content content={content} />
            <Text style={styles.quiet}>
              {updatedBy
                ? t('native.home.tabs.updatedBy', 'Updated by {name}, {time}', {
                    name: updatedBy,
                    time: homeWidgetTime(updatedAt),
                  })
                : t('native.home.tabs.updated', 'Updated {time}', { time: homeWidgetTime(updatedAt) })}
            </Text>
          </View>
        ),
      }))}
    />
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    filled: { gap: theme.spacing(2) },
    // The card already insets its body, so rows line up with the title and the footer.
    row: { paddingHorizontal: 0 },
    text: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      color: theme.colors.text,
    },
    figure: {
      fontFamily: sans,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeight.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    quiet: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
    centered: { textAlign: 'center' },
    stats: { flexDirection: 'row', flexWrap: 'wrap', rowGap: theme.spacing(3) },
    stat: { width: '50%', paddingRight: theme.spacing(2) },
    empty: { alignItems: 'center', gap: theme.spacing(2), paddingVertical: theme.spacing(10) },
    emptyTitle: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
  };
});
