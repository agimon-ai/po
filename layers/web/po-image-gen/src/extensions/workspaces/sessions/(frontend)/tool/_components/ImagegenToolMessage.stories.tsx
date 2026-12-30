import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { ImagegenToolMessage } from './ImagegenToolMessage';

// Deterministic local PNG fixture, no subscription call or remote assets.
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACKElEQVR4nO3TQQ0AIBDAsFODI0Tg3wAe+JAlTSpgn806G4ia7wXAMwNDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHMwBBmYAgzMIQZGMIMDGEGhjADQ5iBIczAEGZgCDMwhBkYwgwMYQaGMANDmIEhzMAQZmAIMzCEGRjCDAxhBoYwA0OYgSHsAlEyb7lqcjAbAAAAAElFTkSuQmCC';
const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'imagegen', args: { prompt: 'A quiet jade landscape' }, ...overrides }).props;

const meta = {
  title: 'Imagegen/ImagegenToolMessage',
  component: ImagegenToolMessage,
  tags: ['style-system'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <ImagegenToolMessage {...props({ running: true })} />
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
      <ImagegenToolMessage
        {...props({
          isError: true,
          result: {
            content: [{ type: 'text', text: 'Image generation quota reached. Try again after your quota resets.' }],
            details: null,
          },
        })}
      />
    </div>
  ),
};
