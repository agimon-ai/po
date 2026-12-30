import type { CanvasBoardBox, CanvasBoardNode } from '../../types/canvasBoard';

/** The cards an export draws and the board rectangle it frames. */
export interface CanvasExportSelection {
  nodes: CanvasBoardNode[];
  bounds: CanvasBoardBox;
}

/** What a card body shows: an inlined raster image as a data: URI, else a line of text. */
export interface CanvasExportContent {
  image?: string;
  text?: string;
}
