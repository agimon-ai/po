/**
 * Keeps native file pickers from opening in Po-launched browsers. A picker is an
 * OS dialog the agent cannot see or close, so it stalls the person's screen.
 * Uploads still work: they set files directly (DOM.setFileInputFiles) without a picker.
 *
 * Runs in the page's main world before page scripts (Playwright init script, extension
 * MAIN-world content script). It is serialized, so it must not reference anything outside itself.
 *
 * The extension runs in the person's own Chrome, where most tabs are theirs. It passes
 * `onlyWhenMarked`, so the guard blocks only while the extension has marked the page as one
 * Po drives (`data-po-picker-guard` on the root element) and the person's own uploads keep working.
 */
export function installFilePickerGuard(onlyWhenMarked = false): void {
  const scope = window as unknown as Record<string, unknown>;
  const marker = '__poFilePickerGuardInstalled__';
  if (scope[marker]) return;
  scope[marker] = true;
  const armed = () => !onlyWhenMarked || document.documentElement?.hasAttribute('data-po-picker-guard') === true;

  const message = 'Po blocked a file picker; use the browser upload tool';
  const warnBlocked = (): void => {
    const pageConsole = Reflect.get(window, 'console') as { warn?: (text: string) => void } | undefined;
    pageConsole?.warn?.(message);
  };
  const isFileInput = (node: unknown) => node instanceof HTMLInputElement && node.type === 'file';
  // Covers direct clicks and label clicks, which forward a click to the input.
  const blockFileInputClick = (event: Event) => {
    if (!armed() || !isFileInput(event.composedPath()[0])) return;
    event.preventDefault();
    warnBlocked();
  };
  window.addEventListener('click', blockFileInputClick, true);

  // A closed shadow root hides its input from window listeners, so listen inside each new root.
  // NOTE: declarative closed shadow roots skip attachShadow; patch them if a site needs it.
  // Read the originals with Reflect.get: each wrapper calls them back with the caller's `this`.
  const attachShadow: Element['attachShadow'] = Reflect.get(Element.prototype, 'attachShadow');
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    root.addEventListener('click', blockFileInputClick, true);
    return root;
  };

  // A detached input's click() never reaches a listener, so stop it at the method.
  const input = HTMLInputElement.prototype;
  const click: HTMLInputElement['click'] = Reflect.get(input, 'click');
  input.click = function (this: HTMLInputElement) {
    if (this.type === 'file' && armed()) {
      warnBlocked();
      return;
    }
    return click.call(this);
  };
  const showPicker: HTMLInputElement['showPicker'] | undefined = Reflect.get(input, 'showPicker');
  if (typeof showPicker === 'function') {
    input.showPicker = function (this: HTMLInputElement) {
      if (this.type === 'file' && armed()) {
        warnBlocked();
        return;
      }
      return showPicker.call(this);
    };
  }

  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    const original = scope[name];
    if (typeof original !== 'function') continue;
    scope[name] = function (this: unknown, ...args: unknown[]) {
      if (!armed()) return Reflect.apply(original, this, args);
      warnBlocked();
      return Promise.reject(new DOMException(message, 'AbortError'));
    };
  }
}
