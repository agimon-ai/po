import { useT } from '@agimon-ai/po-core/native';
import {
  authorImageOpener,
  Button,
  ChevronRightIcon,
  fontOf,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  type ToolResultImageProps,
} from '@agimon-ai/po-native-components';
import { type ComponentRef, useEffect, useRef, useState } from 'react';
import { Image, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { outputIndex, type RunOutput } from '../_lib/nativeActivity.native';

type Host = ToolResultImageProps['host'];

/** The phone's version of the web gallery: swipe or step through a run's outputs, tap one to see it in a sheet. */
export function ResponseOutputs({
  items,
  host,
  initialOutput = 0,
  initiallyExpanded = false,
}: {
  items: readonly RunOutput[];
  host: Host;
  initialOutput?: number;
  initiallyExpanded?: boolean;
}) {
  const t = useT();
  const [selectedId, setSelectedId] = useState(() => items[initialOutput]?.id ?? items[0]?.id);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const index = outputIndex(items, selectedId);
  const active = items[index];
  const setIndex = (at: number) => setSelectedId(items[at]?.id);
  if (!active) return null;
  // This UI is downloaded, so it can run in an app whose components predate the opener.
  const openInAuthor = typeof authorImageOpener === 'function' ? authorImageOpener(host) : undefined;
  const steps = (
    <View accessibilityLabel={t('templateElegant.outputs.navigation', 'Output navigation')} style={styles.footer}>
      <Button
        variant="ghost"
        size="icon-md"
        accessibilityLabel={t('templateElegant.outputs.previous', 'Previous output')}
        disabled={index === 0}
        onPress={() => setIndex(index - 1)}
      >
        <View style={styles.flip}>
          <ChevronRightIcon size={16} color="dim" />
        </View>
      </Button>
      <Text accessibilityLiveRegion="polite" numberOfLines={1} style={styles.count}>
        {t('templateElegant.outputs.position', '{index} of {total} · {title}', {
          index: index + 1,
          total: items.length,
          title: active.title,
        })}
      </Text>
      <Button
        variant="ghost"
        size="icon-md"
        accessibilityLabel={t('templateElegant.outputs.next', 'Next output')}
        disabled={index === items.length - 1}
        onPress={() => setIndex(index + 1)}
      >
        <ChevronRightIcon size={16} color="dim" />
      </Button>
    </View>
  );
  return (
    <View accessibilityLabel={t('templateElegant.outputs.responseOutputs', 'Response outputs')} style={styles.card}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('templateElegant.outputs.outputs', 'Outputs')}
        </Text>
        <Button
          variant="ghost"
          size="sm"
          accessibilityLabel={t('templateElegant.outputs.expand', 'Expand outputs')}
          onPress={() => setExpanded(true)}
        >
          {t('templateElegant.outputs.expand', 'Expand outputs')}
        </Button>
      </View>
      <Slides
        items={items}
        index={index}
        onIndex={setIndex}
        onOpen={(at) => {
          setIndex(at);
          setExpanded(true);
        }}
      />
      {steps}
      <Sheet open={expanded} onOpenChange={setExpanded}>
        <SheetContent
          footer={
            <>
              {openInAuthor ? (
                <View style={styles.action}>
                  <Button
                    variant="outline"
                    accessibilityLabel={t('templateElegant.outputs.openInAuthorLabel', 'Open {title} in Author', {
                      title: active.title,
                    })}
                    accessibilityHint={t(
                      'templateElegant.outputs.openInAuthorHint',
                      'View full size and give feedback',
                    )}
                    onPress={() => {
                      // Author's canvas waits for the sheet to leave, so close first.
                      setExpanded(false);
                      void openInAuthor({ ...active.image, title: active.title });
                    }}
                  >
                    {t('templateElegant.outputs.openInAuthor', 'Open in Author')}
                  </Button>
                </View>
              ) : null}
              {steps}
            </>
          }
        >
          <SheetHeader closeLabel={t('templateElegant.outputs.close', 'Close outputs')}>
            <SheetTitle>{t('templateElegant.outputs.responseOutputs', 'Response outputs')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <Image
              source={{ uri: `data:${active.image.mimeType};base64,${active.image.data}` }}
              accessibilityLabel={active.title}
              resizeMode="contain"
              style={styles.picture}
            />
          </SheetBody>
        </SheetContent>
      </Sheet>
    </View>
  );
}

/** One page per output; swiping and the arrows move the same index. */
function Slides({
  items,
  index,
  onIndex,
  onOpen,
}: {
  items: readonly RunOutput[];
  index: number;
  onIndex: (index: number) => void;
  onOpen: (index: number) => void;
}) {
  const t = useT();
  // A horizontal scroller does not stretch its pages, so each page takes the measured frame.
  const [frame, setFrame] = useState({ width: 0, height: 0 });
  const width = frame.width;
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  useEffect(() => {
    if (width > 0) scroller.current?.scrollTo({ x: index * width, animated: true });
  }, [index, width]);
  return (
    <ScrollView
      ref={scroller}
      horizontal
      pagingEnabled
      showsHorizontalScrollIndicator={false}
      onLayout={(event) => setFrame(event.nativeEvent.layout)}
      onMomentumScrollEnd={(event) => {
        if (width > 0) onIndex(Math.round(event.nativeEvent.contentOffset.x / width));
      }}
      style={styles.strip}
    >
      {items.map((item, at) => (
        <View
          key={item.id}
          accessibilityElementsHidden={at !== index}
          importantForAccessibility={at === index ? 'auto' : 'no-hide-descendants'}
          style={[styles.slide, { width, height: frame.height }]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('templateElegant.outputs.openItem', 'Open {title}', { title: item.title })}
            accessibilityHint={t('templateElegant.outputs.openItemHint', 'Shows the output in a sheet')}
            onPress={() => onOpen(at)}
            style={styles.fill}
          >
            <Image
              source={{ uri: `data:${item.image.mimeType};base64,${item.image.data}` }}
              resizeMode="contain"
              style={styles.fill}
            />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    card: {
      overflow: 'hidden',
      marginHorizontal: theme.spacing(4),
      marginVertical: theme.spacing(1),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
    },
    // Most of the screen, with the sheet's header and pinned controls still in view.
    picture: { width: '100%', height: rt.screen.height * 0.6 },
    action: {
      borderTopWidth: 1,
      borderTopColor: theme.colors['border-soft'],
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
      borderBottomWidth: 1,
      borderBottomColor: theme.colors['border-soft'],
      paddingLeft: theme.spacing(4),
      paddingRight: theme.spacing(2),
      paddingVertical: theme.spacing(1),
    },
    title: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    // The web's max-h-64 preview.
    strip: { height: 224 },
    fill: { flex: 1 },
    slide: { padding: theme.spacing(3) },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      borderTopWidth: 1,
      borderTopColor: theme.colors['border-soft'],
      paddingHorizontal: theme.spacing(2),
      paddingVertical: theme.spacing(1),
    },
    flip: { transform: [{ rotate: '180deg' }] },
    count: {
      flex: 1,
      minWidth: 0,
      textAlign: 'center',
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
  };
});
