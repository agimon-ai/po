import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { openCampAudio } from './campAudio';
import { requestCampSpeech } from './campSpeech';

interface Selection {
  selectedId: string | null;
  idle: boolean;
  ready: boolean;
  dormant?: boolean;
  covered: boolean;
  floor: RefObject<HTMLDivElement | null>;
}

// Browser policy or lack of Web Audio leaves the camp muted with a retry control.
function tryOpen() {
  try {
    return openCampAudio();
  } catch (error) {
    globalThis.reportError(new Error('Outback audio initialization failed', { cause: error }));
    return null;
  }
}
export function useCampAudio({ selectedId, idle, ready, covered, floor, dormant = false }: Selection) {
  const [audio, setAudio] = useState<ReturnType<typeof openCampAudio> | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const [request, setRequest] = useState<{ id: string; work: boolean } | null>(null);
  // Starting work in an open chat (or enabling sound mid-turn) has no selection event.
  // Track transitions, not streaming text, so a failed utterance cannot retry forever.
  const workId = audio && !idle && !dormant && ready ? selectedId : null;
  const [previousWork, setPreviousWork] = useState<string | null>(null);
  if (workId !== previousWork) {
    setPreviousWork(workId);
    if (workId && !quiet && (!request || request.id === workId)) setRequest({ id: workId, work: true });
  }
  const lastPhrase = useRef(-1);

  function toggle() {
    if (audio) {
      setAudio(null);
      setRequest(null);
      return;
    }
    const next = tryOpen();
    setAudio(next);
    setUnavailable(next === null);
  }

  useLayoutEffect(() => {
    if (!audio) return;
    const node = floor.current;
    // Voice state lives in both the camp dock and the session footer.
    const update = () =>
      setQuiet(document.hidden || !!node?.querySelector('button[data-voice-phase]:not([data-voice-phase="idle"])'));
    update();
    const observer = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type === 'attributes' ||
            [...record.addedNodes, ...record.removedNodes].some(
              (child) =>
                child instanceof Element &&
                (child.hasAttribute('data-voice-phase') || child.querySelector('[data-voice-phase]')),
            ),
        )
      )
        update();
    });
    if (node)
      observer.observe(node, {
        attributes: true,
        attributeFilter: ['data-voice-phase'],
        subtree: true,
        childList: true,
      });
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      audio.close();
    };
  }, [audio, floor]);

  useLayoutEffect(() => {
    if (!audio) return;
    let active = true;
    void audio.audible(!quiet).catch(() => {
      if (active) {
        setAudio(null);
        setUnavailable(true);
      }
    });
    return () => {
      active = false;
    };
  }, [audio, quiet]);

  // A tab restore, background activity settling or a late attach is not a
  // selection. Give navigation time to attach, but never queue stale hellos.
  useEffect(() => {
    if (!request) return;
    if (request.work && request.id === selectedId && ready && !covered) return;
    const deadline = setTimeout(() => setRequest(null), 8000);
    return () => clearTimeout(deadline);
  }, [request, selectedId, ready, covered]);
  const selected = request?.id === selectedId;
  const wasSelected = useRef(false);
  const issued = useRef<typeof request>(null);
  useLayoutEffect(() => {
    if (!request) {
      wasSelected.current = false;
      return;
    }
    if (
      !audio ||
      quiet ||
      (selected && dormant) ||
      (wasSelected.current && !selected) ||
      (selected && idle === request.work) ||
      issued.current === request
    ) {
      setRequest(null);
      return;
    }
    if (!selected) return;
    wasSelected.current = true;
    if (!ready || covered) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = () => {
      if (!signal.aborted) setRequest(null);
    };
    function nextGreeting() {
      const previous = lastPhrase.current;
      const phrase = previous < 0 ? Math.floor(Math.random() * 5) : (previous + 1 + Math.floor(Math.random() * 4)) % 5;
      lastPhrase.current = phrase;
      return phrase;
    }
    async function speak(player: NonNullable<typeof audio>, id: string, work: boolean) {
      try {
        const blob = await requestCampSpeech(id, work ? 'working' : nextGreeting(), signal);
        if (signal.aborted) return;
        if (!blob || !(await player.play(blob, signal, finish))) {
          finish();
          return;
        }
        if (!signal.aborted) {
          setUnavailable(false);
          setSpeaking(id);
        }
      } catch (error) {
        if (signal.aborted) return;
        setUnavailable(true);
        finish();
        globalThis.reportError(new Error('Outback speech request or playback failed', { cause: error }));
      }
    }
    const timer = setTimeout(() => {
      issued.current = request;
      void speak(audio, request.id, request.work);
    }, 320);
    return () => {
      clearTimeout(timer);
      controller.abort();
      audio.stop();
      setSpeaking(null);
    };
  }, [request, selected, idle, ready, audio, covered, quiet, dormant]);

  return {
    enabled: !!audio,
    setProximity: audio?.setProximity,
    unavailable,
    toggle,
    speaking,
    choose(id: string, eligible: boolean, work = false) {
      wasSelected.current = false;
      setRequest(audio && eligible && !quiet && id !== selectedId ? { id, work } : null);
    },
  };
}
