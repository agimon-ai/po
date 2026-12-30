/**
 * Stealth overrides injected into the MAIN world before page scripts run.
 * Masks automation signals that anti-bot systems (TikTok, etc.) detect.
 */

export function installStealthOverrides(): void {
  const marker = '__browseToolStealthInstalled__';
  if ((globalThis as Record<string, unknown>)[marker]) {
    return;
  }
  (globalThis as Record<string, unknown>)[marker] = true;

  const overrides = () => {
    const w = window as typeof window & { __browseToolStealthInstalled__?: boolean };
    if (w.__browseToolStealthInstalled__) {
      return;
    }
    w.__browseToolStealthInstalled__ = true;

    // 1. Mask navigator.webdriver
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
      configurable: true,
    });

    // 2. Normalize navigator.hardwareConcurrency (Docker containers often expose 1-2 cores)
    if (navigator.hardwareConcurrency < 4) {
      Object.defineProperty(navigator, 'hardwareConcurrency', {
        get: () => 8,
        configurable: true,
      });
    }

    // 3. Override permissions.query to return "prompt" for notifications
    //    Chrome for Testing defaults to "denied" which is a known fingerprint.
    const originalQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (descriptor: PermissionDescriptor) => {
      if (descriptor.name === 'notifications') {
        return Promise.resolve({ state: 'prompt', onchange: null } as PermissionStatus);
      }
      return originalQuery(descriptor);
    };

    // 4. Spoof navigator.plugins with realistic entries (empty plugins = headless signal)
    const pluginCount = (navigator as { plugins: { length: number } }).plugins.length;
    if (pluginCount === 0) {
      Object.defineProperty(navigator, 'plugins', {
        get: () => {
          const plugins = [
            { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            {
              name: 'Chrome PDF Plugin',
              filename: 'internal-pdf-viewer',
              description: 'Portable Document Format',
            },
            {
              name: 'Chrome PDF Viewer',
              filename: 'internal-pdf-viewer',
              description: 'Portable Document Format',
            },
            {
              name: 'Native Client',
              filename: 'internal-nacl-plugin',
              description: '',
            },
          ];
          const arr: Record<string, unknown> = { length: plugins.length };
          for (let i = 0; i < plugins.length; i++) {
            arr[i] = plugins[i];
          }
          return arr;
        },
        configurable: true,
      });
    }

    // 5. Mask Chrome automation-related chrome.runtime detection
    //    Pages can check if chrome.runtime.id exists to detect extensions
    try {
      const g = globalThis as Record<string, unknown>;
      const cr = g.chrome as Record<string, unknown> | undefined;
      if (cr && cr.runtime && (cr.runtime as Record<string, unknown>).id) {
        const origRuntime = cr.runtime as Record<string, unknown>;
        const handler: ProxyHandler<Record<string, unknown>> = {
          get(target, prop) {
            if (prop === 'id') {
              return undefined;
            }
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        };
        g.chrome = new Proxy(cr, {
          get(target, prop) {
            if (prop === 'runtime') {
              return new Proxy(origRuntime, handler);
            }
            return Reflect.get(target, prop);
          },
        });
      }
    } catch {
      // chrome.runtime proxy may fail in some contexts — non-critical
    }

    // 6. Canvas fingerprint noise — deterministic per session
    (() => {
      const seed = (Math.random() * 0xffffffff) >>> 0;

      const xorshift32 = (state: number): number => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
      };

      const noiseForPixel = (index: number): number => {
        const hash = xorshift32(seed ^ ((index * 2654435761) >>> 0));
        return (hash % 3) - 1;
      };

      // oxlint-disable-next-line typescript/unbound-method -- Capture the native method, then invoke it with the original receiver via apply.
      const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (
        ...args: [number, number, number, number, ...unknown[]]
      ) {
        const imageData = origGetImageData.apply(this, args as Parameters<typeof origGetImageData>);
        const { data } = imageData;
        for (let i = 0; i < data.length; i += 64) {
          const n = noiseForPixel(i >>> 2);
          data[i] = Math.max(0, Math.min(255, data[i] + n));
          data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + n));
        }
        return imageData;
      };

      // oxlint-disable-next-line typescript/unbound-method -- Capture the native method, then invoke it with the original receiver via apply.
      const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function (...args: [string?, number?]) {
        try {
          const ctx = this.getContext('2d');
          if (ctx) {
            const img = ctx.getImageData(0, 0, this.width, this.height);
            ctx.putImageData(img, 0, 0);
          }
        } catch {
          // WebGL canvas or tainted canvas — skip noise
        }
        return origToDataURL.apply(this, args as Parameters<typeof origToDataURL>);
      };

      // oxlint-disable-next-line typescript/unbound-method -- Capture the native method, then invoke it with the original receiver via apply.
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (callback: BlobCallback, ...rest: [string?, number?]) {
        try {
          const ctx = this.getContext('2d');
          if (ctx) {
            const img = ctx.getImageData(0, 0, this.width, this.height);
            ctx.putImageData(img, 0, 0);
          }
        } catch {
          // WebGL canvas or tainted canvas — skip noise
        }
        return origToBlob.call(
          this,
          callback,
          ...(rest as Parameters<typeof origToBlob> extends [BlobCallback, ...infer R] ? R : []),
        );
      };
    })();

    // 7. WebGL fingerprint masking — realistic renderer/vendor strings
    (() => {
      const SPOOFED_VENDOR = 'Google Inc. (NVIDIA)';
      const SPOOFED_RENDERER = 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      const UNMASKED_VENDOR = 0x9245;
      const UNMASKED_RENDERER = 0x9246;

      const patchGetParameter = (proto: { getParameter: (pname: number) => unknown }) => {
        const original = proto.getParameter;
        proto.getParameter = function (pname: number) {
          if (pname === UNMASKED_VENDOR) return SPOOFED_VENDOR;
          if (pname === UNMASKED_RENDERER) return SPOOFED_RENDERER;
          return original.call(this, pname);
        };
      };

      if (typeof WebGLRenderingContext !== 'undefined') {
        patchGetParameter(WebGLRenderingContext.prototype);
      }
      if (typeof WebGL2RenderingContext !== 'undefined') {
        patchGetParameter(WebGL2RenderingContext.prototype);
      }
    })();
  };

  const script = document.createElement('script');
  script.textContent = `(${overrides.toString()})();`;
  (document.documentElement || document.head || document.body).appendChild(script);
  script.remove();
}
