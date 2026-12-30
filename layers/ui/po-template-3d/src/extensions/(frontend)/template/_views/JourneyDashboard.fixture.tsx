import { BellIcon, Button, GearIcon, HomeIcon, PlusIcon, UsersIcon } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';

import { bounds, type Journey, type Panel, type Preferences } from './Journey.fixture';
import { JourneyGlobal } from './JourneyGlobal.fixture';
import { JourneyHud } from './JourneyHud.fixture';
import { cast, identify, navigate, type Location, type Navigation } from './JourneyNavigation.fixture';
import { JourneyScene } from './JourneyScene.fixture';
import { JourneyWorkspace } from './JourneyWorkspace.fixture';

interface Start {
  count?: number;
  chat?: string;
  sheet?: Panel;
  delay?: number;
  lost?: boolean;
  reduced?: boolean;
  draft?: string;
  initialActions?: boolean;
  mixed?: boolean;
  via?: Panel[];
  restored?: Navigation;
  checkpoint?: (state: Navigation) => void;
}

function Dock(props: Journey) {
  const { selected } = props;
  const items = [
    ['Home', 'home', HomeIcon],
    ['Sessions', 'sessions', UsersIcon],
    ['New session', 'create', PlusIcon],
    ['Activity', selected ? 'activity' : 'monitor', BellIcon],
    ['Settings', 'settings', GearIcon],
  ] as const;
  return (
    <nav
      aria-label="Camp"
      style={{
        position: 'absolute',
        bottom: 'calc(10px + env(safe-area-inset-bottom))',
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        alignItems: 'center',
        gap: 'clamp(6px, 2vw, 14px)',
        zIndex: 20,
      }}
    >
      {items.map(([label, panel, Icon]) => {
        const raised = panel === 'create';
        return (
          <Button
            variant="ghost"
            key={label}
            aria-label={label}
            title={label}
            onClick={() => props.open(panel)}
            style={{
              borderRadius: '50%',
              width: raised ? 60 : 48,
              height: raised ? 60 : 48,
              padding: 0,
              transform: raised ? 'translateY(-6px)' : undefined,
              backdropFilter: 'blur(18px)',
              border: '1px solid #ffe4b363',
              background: raised ? 'linear-gradient(#ffe2a4,#efad56)' : 'linear-gradient(#392a3bd9,#1b1527dd)',
              color: raised ? '#382032' : '#fff0d5',
              boxShadow: 'inset 0 1px 1px #fff2,0 5px 18px #13091955',
            }}
          >
            <Icon aria-hidden />
          </Button>
        );
      })}
    </nav>
  );
}

export function JourneyDashboard({
  count = 5,
  chat,
  sheet,
  delay = 280,
  lost = false,
  reduced = false,
  draft = '',
  initialActions = false,
  mixed = false,
  via = [],
  restored,
  checkpoint,
}: Start) {
  const root = useRef<HTMLDivElement>(null);
  const [layout, measure] = useState(() => bounds(390, 844));
  const [graphicsLost, setLost] = useState(lost);
  const [preferences, preview] = useState<Preferences>(() => ({
    reduced:
      reduced || (typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
    day: false,
    paused: false,
    dark: true,
    opacity: 0.85,
  }));
  const [state, dispatch] = useReducer(
    navigate,
    restored ?? {
      sessions: mixed
        ? [
            ...cast(count),
            { id: 'guest', assistant: 'Guest', profile: '', title: 'General', running: false },
            { id: 'custom', assistant: 'Ari', profile: 'ari', title: 'Research', running: false },
          ]
        : cast(count),
      location: {
        id: chat ?? null,
        sheets: [...via, ...(sheet ? [sheet] : [])].map((panel) => ({ panel, subject: chat ?? null })),
      },
      revision: 0,
      ready: 0,
      drafts: chat ? { [chat]: draft } : {},
    },
  );
  const { location, revision, sessions } = state;
  useLayoutEffect(() => {
    checkpoint?.({ ...state, location: { id: location.id, sheets: [] } });
  }, [state, location.id, checkpoint]);
  const view = identify(state);
  const { selected, opening } = view;
  useLayoutEffect(() => {
    const element = root.current!;
    const update = () => {
      const viewport = window.visualViewport;
      const height = Math.round(viewport?.height ?? window.innerHeight);
      element.style.height = height + 'px';
      element.style.top = (viewport?.offsetTop ?? 0) + 'px';
      const bottom = parseFloat(getComputedStyle(element).paddingBottom) || 0;
      const size = bounds(element.clientWidth, element.clientHeight - bottom);
      measure({ ...size, height: element.clientHeight, dockHeight: size.dockHeight + bottom });
    };
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, []);
  useEffect(() => {
    if (!opening) return;
    const timer = window.setTimeout(() => dispatch({ type: 'ready', revision }), delay);
    return () => window.clearTimeout(timer);
  }, [opening, revision, delay]);
  // Keep history local to a standalone preview or Storybook canvas, never its manager.
  const origin = useRef(location);
  const route = useRef<string | null>(null);
  const triggers = useRef<HTMLElement[]>([]);
  const previousLocation = useRef(location);
  useLayoutEffect(() => {
    const prior = previousLocation.current;
    previousLocation.current = location;
    const depth = location.sheets.length;
    if (depth >= prior.sheets.length || prior.id !== location.id) return;
    const target = triggers.current[depth];
    triggers.current.length = depth;
    const frame = requestAnimationFrame(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
      else if (!depth) root.current?.querySelector<HTMLElement>('nav button')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [location]);
  useEffect(() => {
    const token = crypto.randomUUID();
    route.current = token;
    const restore = (event: PopStateEvent) => {
      if (event.state?.camp === token) dispatch({ type: 'visit', location: event.state.destination });
    };
    const previous = history.state;
    history.replaceState({ ...previous, camp: token, destination: origin.current }, '');
    window.addEventListener('popstate', restore);
    return () => {
      window.removeEventListener('popstate', restore);
      if (history.state?.camp === token) history.replaceState(previous, '');
    };
  }, []);
  const visit = useCallback((location: Location) => {
    if (route.current) history.pushState({ camp: route.current, destination: location }, '');
    dispatch({ type: 'visit', location });
  }, []);
  const back = useCallback(
    () =>
      visit(location.sheets.length ? { ...location, sheets: location.sheets.slice(0, -1) } : { id: null, sheets: [] }),
    [location, visit],
  );
  const select = useCallback((id: string) => visit({ id, sheets: [] }), [visit]);
  const open = useCallback(
    (panel: Panel, sessionId?: string) => {
      if (document.activeElement instanceof HTMLElement)
        triggers.current[location.sheets.length] = document.activeElement;
      visit({
        ...location,
        sheets: [...location.sheets, { panel, subject: sessionId ?? location.sheets.at(-1)?.subject ?? location.id }],
      });
    },
    [location, visit],
  );
  const props: Journey = {
    ...layout,
    ...view,
    sessions,
    initialActions,
    ancestors: location.sheets.slice(0, -1).map((item) => item.panel),
    preferences,
    preview,
    graphicsLost,
    retryGraphics: () => setLost(false),
    back,
    select,
    open,
    create: (session) => {
      if (sessions.some((row) => row.id === session.id)) return;
      dispatch({ type: 'create', session });
      if (route.current) history.replaceState({ camp: route.current, destination: { id: session.id, sheets: [] } }, '');
    },
    setDraft: (text) => {
      if (selected) dispatch({ type: 'draft', id: selected.id, text });
    },
    setRunning: (value) => {
      if (selected) dispatch({ type: 'running', id: selected.id, value });
    },
  };
  return (
    <div
      ref={root}
      data-outback-journey=""
      style={{
        position: 'fixed',
        inset: 0,
        overflow: 'hidden',
        paddingBottom: 'env(safe-area-inset-bottom)',
        boxSizing: 'border-box',
        background: '#26192b',
        color: 'var(--po-text)',
        fontFamily: 'IBM Plex Sans, sans-serif',
      }}
    >
      <JourneyScene {...props} />
      <JourneyHud {...props} />
      <Dock {...props} />
      <JourneyWorkspace {...props} />
      <JourneyGlobal {...props} />
    </div>
  );
}
