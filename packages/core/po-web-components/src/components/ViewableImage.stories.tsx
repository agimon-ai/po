import { ViewableImage } from './ViewableImage';

const PICTURE =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='320'%3E%3Crect width='640' height='320' fill='%23303446'/%3E%3Crect x='40' y='120' width='160' height='80' rx='8' fill='none' stroke='%23a6d189' stroke-width='3'/%3E%3Crect x='440' y='120' width='160' height='80' rx='8' fill='none' stroke='%23a6d189' stroke-width='3'/%3E%3Cpath d='M200 160H440' stroke='%23c6d0f5' stroke-width='3'/%3E%3C/svg%3E";

const meta = {
  title: 'Components/ViewableImage',
  component: ViewableImage,
  tags: ['style-system'],
};

export default meta;

/** A tool result picture: click it to open the full-screen viewer. */
export const Playground = {
  render: () => (
    <div className="flex min-h-96 flex-col bg-po-bg p-6">
      <ViewableImage
        src={PICTURE}
        alt="Screenshot result"
        className="max-h-48 max-w-full rounded-md border border-po-border-soft"
      />
    </div>
  ),
};
