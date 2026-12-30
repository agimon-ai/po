import { runBrowserCallback } from '@agimon-ai/po-core/web';
import { loadSessionAsset } from '@agimon-ai/po-web-dashboard';
import { useLayoutEffect, useRef, useState } from 'react';

import type { VisualBinding } from '../_domain/visuals';

export type Result = { image: HTMLImageElement; bytes: number } | 'decode' | 'unavailable';

function readObjectUrlBlob(url: string): Promise<Blob> {
  return runBrowserCallback(({ resolve, reject }) => {
    const request = new XMLHttpRequest();
    request.open('GET', url);
    request.responseType = 'blob';
    request.onload = () => {
      if (request.response instanceof Blob) resolve(request.response);
      else reject(new Error('Invalid PNG'));
    };
    request.onerror = () => reject(new Error('Invalid PNG'));
    request.onabort = () => reject(new Error('Invalid PNG'));
    request.send();
    return () => {
      request.onload = null;
      request.onerror = null;
      request.onabort = null;
    };
  });
}

function decode(binding: VisualBinding, publish: (result: Result) => void) {
  let disposed = false;
  let release: (() => void) | undefined;
  void loadSessionAsset(binding.sourceSessionId, binding.assetPath).then(
    async (asset) => {
      if (disposed) {
        asset.dispose();
        return;
      }
      release = asset.dispose.bind(asset);
      try {
        // Read only the sealed loader's object URL, never the supplied path.
        const blob = await readObjectUrlBlob(asset.url);
        const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
        if (signature.join(',') !== '137,80,78,71,13,10,26,10') throw new Error('Invalid PNG');
        if (disposed) return;
        const image = new Image();
        image.src = asset.url;
        await image.decode();
        if (!image.naturalWidth || !image.naturalHeight) throw new Error('Empty image');
        if (!disposed) publish({ image, bytes: blob.size });
      } catch {
        if (disposed) return;
        release();
        release = undefined;
        publish('decode');
      }
    },
    () => {
      if (!disposed) publish('unavailable');
    },
  );
  return () => {
    disposed = true;
    release?.();
  };
}

// Each selection has a distinct identity even when a path is selected again.
// Applying transfers the same decoded handle to the scene without refetching.
export function useDecoded(bindings: readonly VisualBinding[]) {
  const live = useRef(new Map<VisualBinding, () => void>());
  const [results, setResults] = useState(new Map<VisualBinding, Result>());
  useLayoutEffect(
    () => () => {
      for (const dispose of live.current.values()) dispose();
      live.current.clear();
    },
    [],
  );
  useLayoutEffect(() => {
    for (const [binding, dispose] of live.current) {
      if (!bindings.includes(binding)) {
        dispose();
        live.current.delete(binding);
        setResults((previous) => {
          const next = new Map(previous);
          next.delete(binding);
          return next;
        });
      }
    }
    for (const binding of bindings) {
      if (!live.current.has(binding))
        live.current.set(
          binding,
          decode(binding, (result) => setResults((previous) => new Map(previous).set(binding, result))),
        );
    }
  }, [bindings]);
  return results;
}
