import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. The states and fixtures mirror the web story.
 * Dark only: the light scheme waits on approval of this one.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ImagegenToolMessage } from './ImagegenToolMessage.native';
import { SESSION_IMAGES } from './storyImages';

const PNG = SESSION_IMAGES[0]!.src.slice('data:image/png;base64,'.length);

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'imagegen', args: { prompt: 'A quiet jade landscape' }, ...overrides }).props;

function State({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <View style={styles.state}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

function Cards() {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('dark');
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <State caption="running">
          <ImagegenToolMessage {...props({ running: true })} />
        </State>
        <State caption="saved">
          <ImagegenToolMessage
            {...props({
              result: {
                content: [
                  { type: 'image', data: PNG, mimeType: 'image/png' },
                  { type: 'text', text: 'Saved to ~/.po/generated_images/session/call.png' },
                ],
                details: { savedPath: '~/.po/generated_images/session/call.png' },
              },
            })}
          />
        </State>
        <State caption="edit · not saved">
          <ImagegenToolMessage
            {...props({
              args: { prompt: 'Keep the sky transparent', referenced_image_paths: ['/tmp/landscape.png'] },
              result: {
                content: [
                  { type: 'image', data: PNG, mimeType: 'image/png' },
                  { type: 'text', text: 'Image created, but could not be saved. Use the image above.' },
                ],
                details: {
                  saveWarning: 'Could not save image',
                  inputImages: [
                    {
                      path: '/tmp/landscape.png',
                      sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                    },
                  ],
                },
              },
            })}
          />
        </State>
        <State caption="failed">
          <ImagegenToolMessage
            {...props({
              isError: true,
              result: {
                content: [{ type: 'text', text: 'Image generation quota reached. Try again after your quota resets.' }],
                details: null,
              },
            })}
          />
        </State>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Imagegen/ImagegenToolMessage',
  component: ImagegenToolMessage,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, gap: theme.spacing(6), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));
