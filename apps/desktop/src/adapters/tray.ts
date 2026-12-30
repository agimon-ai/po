import { app, Menu, nativeImage, type Rectangle, Tray } from 'electron';

let tray: Tray | undefined;

/**
 * Keeps Po reachable while the cockpit is hidden. A click opens the quick chat; the menu (right click, or the
 * only menu on Linux, which reports no clicks reliably) shows or quits Po.
 */
export function createTray(input: {
  iconPath: string;
  onShow: () => void;
  onQuickChat: (icon: Rectangle) => void;
}): void {
  const icon = nativeImage.createFromPath(input.iconPath).resize({ width: 16 });
  if (icon.isEmpty()) throw new Error('The Po menu bar icon could not be loaded.');

  // Held at module scope so the icon is not garbage collected.
  tray = new Tray(icon);
  const created = tray;
  created.setToolTip('Po');
  const items = [
    { label: 'Show Po', click: input.onShow },
    { label: 'Quit Po', click: () => app.quit() },
  ];
  if (process.platform === 'linux') {
    created.setContextMenu(
      Menu.buildFromTemplate([{ label: 'Quick chat', click: () => input.onQuickChat(created.getBounds()) }, ...items]),
    );
    return;
  }
  const menu = Menu.buildFromTemplate(items);
  created.on('click', (_event, bounds) => input.onQuickChat(bounds));
  created.on('right-click', () => created.popUpContextMenu(menu));
}
