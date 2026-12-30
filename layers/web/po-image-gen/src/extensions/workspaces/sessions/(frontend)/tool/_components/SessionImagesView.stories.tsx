import { Button, MediaPreview, Textarea } from '@agimon-ai/po-web-components';

import { ImageViewerView } from './SessionImagesView';
import { SESSION_IMAGES as images } from './storyImages';
const noop = () => undefined;
const meta = { title: 'Imagegen/SessionImages', component: ImageViewerView, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView image={images[0]} state="ready" />
    </div>
  ),
};
export const Viewer = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView image={images[0]} state="ready" />
    </div>
  ),
};
export const ViewerAuthorEnabled = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView
        image={images[0]}
        state="ready"
        feedback={
          <div className="flex flex-col gap-2 border-t border-po-border pt-3">
            <div className="flex gap-2">
              <Button variant="outline">Select</Button>
              <Button variant="outline">Region</Button>
              <Button variant="outline">Point</Button>
              <Button variant="outline">Draw</Button>
            </div>
            <MediaPreview src={images[0].src} path="generated-image.png" kind="image" className="max-h-80" />
            <p className="text-sm text-po-dim">Add feedback to refine this image. The original stays unchanged.</p>
            <Textarea aria-label="Image feedback" placeholder="What would you like to change?" />
            <Button onClick={noop} className="self-end">
              Send feedback
            </Button>
          </div>
        }
      />
    </div>
  ),
};
export const Loading = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView image={{ id: 'loading', label: 'Image loading' }} state="loading" />
    </div>
  ),
};
export const Error = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView image={images[0]} state="error" />
    </div>
  ),
};

// Original illustration for the catalog, not a generation result.
const lake = `<svg style="--po-teal:#8fbcbb;--po-yellow:#ebcb8b;--po-magenta:#d78293;--po-on-selected:white;--po-deep:#183137;--po-cyan:#639a97;--po-selected:#427675;--po-rail:#2d585a;--po-blue:#88b0cb" role="img" aria-label="Illustration of a pink sun above misty jade mountains, reflected in a still lake" viewBox="0 0 600 322" width="600" height="322" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="var(--po-teal)"/><stop offset="1" stop-color="var(--po-yellow)"/></linearGradient><linearGradient id="lake" x2="0" y2="1"><stop stop-color="var(--po-teal)"/><stop offset="1" stop-color="var(--po-blue)"/></linearGradient><g id="fir" fill="var(--po-deep)"><path d="M0 0l-6 17 3 -1 -8 16 5 -2 -9 18h13v12h4V48h13L6 30l5 2 -8 -16 3 1Z"/></g></defs><path fill="url(#sky)" d="M0 0h600v204H0z"/><circle cx="383" cy="112" r="57" fill="var(--po-magenta)"/>
<path fill="var(--po-on-selected)" opacity=".5" d="M138 62q42-4 54-7t18 2l56 5zM339 97l86-6 22 2 60 4zM177 96l-56-3 6-5-73 8z"/>
<path fill="var(--po-teal)" d="M0 123l105-48 32 4 27-9 138 66 21-7 50 20 112-38 53 7 62-55v145H0Z"/>
<path fill="var(--po-cyan)" d="M0 49l113 65 39-7 108 39 42 2 84 30 60-30 11 4 94-54 49-16v130H0Z"/>
<path fill="var(--po-selected)" opacity=".65" d="M0 110l88 21 83 29 43-6 47 13 71 25 117-19 151-53v91H0Z"/>
<path fill="url(#lake)" d="M0 195h600v127H0z"/>
<path fill="var(--po-teal)" d="M0 207l290-9 51 4-123 34-47-7-102 38zM600 198l-175 2 8 8 56 7 111 35z"/>
<path fill="var(--po-rail)" d="M0 126l156 54 86 19H0zm600 10l-93 34-42 20-47 10h182z"/>
<path stroke="var(--po-yellow)" stroke-linecap="round" stroke-width="2" d="M357 201h48m-32 5h33m-61 6h52m-11 8h33m-78 9h56m-23 13h22m-43 13h40m-26 25h58"/>
<path stroke="var(--po-deep)" fill="none" stroke-width="2" stroke-linecap="round" d="M268 73q8 0 13 6 2-7 12-9m9-18q6-1 8 4 1-4 7-6m-73 36q5-1 8 3 1-4 7-4"/>
<path fill="var(--po-deep)" d="M0 205l139 75 82 7 45 19 106 16H0zm600 48-42 33-108 21-20 15h170Z"/>
<use href="#fir" transform="translate(8 65) scale(3)"/>
<use href="#fir" transform="translate(59 143) scale(2)"/>
<use href="#fir" transform="translate(97 111) scale(3)"/>
<use href="#fir" transform="translate(134 191) scale(1.7)"/>
<use href="#fir" transform="translate(166 228) scale(1.2)"/>
<use href="#fir" transform="translate(212 246) scale(1)"/>
<use href="#fir" transform="translate(595 68) scale(4)"/>
<use href="#fir" transform="translate(538 157) scale(2.5)"/>
<use href="#fir" transform="translate(513 240) scale(1.3)"/>
<use href="#fir" transform="translate(486 266) scale(0.8)"/>
<use href="#fir" transform="translate(46 104) scale(1)"/>
<use href="#fir" transform="translate(69 129) scale(1)"/>
<use href="#fir" transform="translate(102 155) scale(0.7)"/>
<use href="#fir" transform="translate(152 165) scale(0.5)"/>
<use href="#fir" transform="translate(552 107) scale(1)"/>
<use href="#fir" transform="translate(500 146) scale(0.7)"/>
<use href="#fir" transform="translate(473 163) scale(0.5)"/></svg>`;
export const IllustratedViewer = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <ImageViewerView
        image={{
          id: 'lake',
          label: 'Jade mountains',
          src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(lake),
        }}
        state="ready"
      />
    </div>
  ),
};
