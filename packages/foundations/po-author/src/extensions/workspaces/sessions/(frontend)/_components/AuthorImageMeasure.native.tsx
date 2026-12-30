import { useT } from '@agimon-ai/po-core/native';
import { Spinner } from '@agimon-ai/po-native-components';
import { useEffect, useRef, useState } from 'react';
import { Image } from 'react-native';

/** A picture that has not reported its size by now will not; the panel shows the error with Try again. */
const MEASURE_TIMEOUT_MS = 15_000;
/** Reports a data-URI image's natural size. Android's Image.getSize cannot fetch data URIs, so a hidden drawn copy reports it instead. */
export function AuthorImageMeasure({
  uri,
  onMeasured,
}: {
  uri: string;
  onMeasured: (size: { width: number; height: number } | { error: string }) => void;
}) {
  const t = useT();
  const report = useRef(onMeasured);
  report.current = onMeasured;
  const [probe, setProbe] = useState(false);
  useEffect(() => {
    let live = true;
    setProbe(false);
    const timer = setTimeout(() => {
      if (live) report.current({ error: t('author.ui.imageTookTooLong', 'This image took too long to open.') });
    }, MEASURE_TIMEOUT_MS);
    Image.getSize(
      uri,
      (width, height) => {
        if (live) report.current({ width, height });
      },
      () => {
        if (live) setProbe(true);
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [uri]);
  return (
    <>
      <Spinner label={t('author.ui.opening', 'Opening')} />
      {probe && (
        <Image
          source={{ uri }}
          resizeMethod="scale"
          style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
          onLoad={({ nativeEvent: { source } }) => report.current({ width: source.width, height: source.height })}
          onError={({ nativeEvent }) => report.current({ error: String(nativeEvent.error) })}
        />
      )}
    </>
  );
}
