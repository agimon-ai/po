import type { WebTemplateRail } from '@agimon-ai/po-core/web';
import {
  availableThemes,
  crewPortrait,
  sessionsStore,
  useActiveSession,
  useSessionAvatars,
  themeStore,
} from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';

import { useStudioAttention } from '../_activity/useStudioAttention';
import { attentionTotals } from '../_domain/attention';
import { assignFloor } from '../_domain/floor';
import { motionDuration } from '../_domain/pov';
import type { WorldSession } from '../_domain/world';
import { JourneySceneView } from '../_views/JourneySceneView';
import type { StudioStation } from '../_views/StudioTwoDFloorView';
import { useStudioVisuals } from '../_visuals/StudioVisuals';
import { actorName, bundledPortrait, type SessionSummary } from './roomArt';
import { StudioAnchor, type ActorAnchor } from './StudioAnchor';
import { StudioHud, type VoiceRouting } from './StudioHud';
import { useCampAudio } from './useCampAudio';
import { useStudioPose } from './useStudioPose';
import { useTabWorld } from './useTabWorld';
import { WorldMap } from './WorldMap';

interface Props extends VoiceRouting {
  workspaceId: string | null;
  workspaceName: string;
  rail: WebTemplateRail;
  sessions: readonly SessionSummary[];
  tabKey?: string;
  world?: readonly (WorldSession & { summary?: SessionSummary })[];
  general: readonly SessionSummary[];
  selectedId: string | null;
  railShortcutOrder: readonly string[];
  onSelect: (id: string) => void;
  onSelectWorkspace?: (workspaceId: string | null) => void;
  onMore: () => void;
  onHome: () => void;
  covered?: boolean;
  blocked?: boolean;
  rosterOpen?: boolean;
  onRosterOpenChange?: (open: boolean) => void;
  onCreate?: () => void;
  children?: ReactNode;
}

function useReducedMotion() {
  const [query] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)'));
  const [reduced, setReduced] = useState(query.matches);
  useEffect(() => {
    const update = () => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [query]);
  return reduced;
}

export function StudioStage({
  workspaceId,
  workspaceName,
  rail,
  sessions,
  world = [],
  tabKey,
  general,
  selectedId,
  railShortcutOrder,
  onSelect,
  onSelectWorkspace,
  onMore,
  onHome,
  covered = false,
  blocked = false,
  rosterOpen,
  onRosterOpenChange,
  onCreate,
  voiceMode,
  onVoiceTarget,
  children,
}: Props) {
  const { comfort, scenery, portraits } = useStudioVisuals();
  const [hudCovered, setHudCovered] = useState(false);
  const { camps, locations } = useTabWorld(world, tabKey);
  const camp = camps.find((entry) => entry.id === workspaceId);
  const [mapOpen, setMapOpen] = useState(false);
  const [lastVisit, visit] = useState<string | null>(null);
  const center = selectedId ?? lastVisit;
  const clearing = Math.max(0, camp?.clearings.findIndex((rows) => rows.some((row) => row.id === center)) ?? 0);
  const nearby = camp?.clearings[clearing];
  const [rooms] = useState(() => new Map<string, (string | null)[]>());
  const key = JSON.stringify([workspaceId, clearing]);
  const { desks, digits } = assignFloor(
    (nearby ?? sessions).map((item) => item.id),
    rooms.get(key) ?? [],
    railShortcutOrder,
  );
  useLayoutEffect(() => {
    rooms.set(key, desks);
  }, [rooms, key, desks]);
  if (selectedId && selectedId !== lastVisit) visit(selectedId);
  if (mapOpen && (covered || blocked || hudCovered || rosterOpen)) setMapOpen(false);
  const { floor, select: navigate } = useStudioPose(workspaceId, selectedId, onSelect);
  const [anchor, setAnchor] = useState<ActorAnchor | null>(null);
  const themeName = useStore(themeStore, (state) => state.name);
  const dark = availableThemes().find((theme) => theme.name === themeName)?.scheme === 'dark';
  const summaries = new Map(world.map((row) => [row.id, row.summary]));
  const population = camps.flatMap((group) => group.members.flatMap((row) => summaries.get(row.id) ?? []));
  const crew = population.length ? population : workspaceId ? [...sessions, ...general] : sessions;
  const avatars = useSessionAvatars(
    crew.filter((s) => s.profile || actorName(s) === 'portrait').map((s) => s.id),
    sessionsStore.state.byId,
  );
  const attention = useStudioAttention(crew);
  const totals = attentionTotals(sessions.map((item) => attention.get(item.id)!));
  function station(session: SessionSummary): StudioStation {
    const { id, name } = session;
    const slot = desks.indexOf(id);
    const { status, tone } = attention.get(id)!;
    const fallback = crewPortrait(session.profile?.name ?? name, 'face').src;
    const bundled = bundledPortrait(session);
    const custom = portraits.get(id) ?? avatars[id];
    return {
      id,
      name,
      profileName: session.profile?.name,
      slot: slot < 0 ? null : slot,
      shortcut: digits.get(id),
      status,
      tone,
      portrait: (
        <img
          alt=""
          draggable={false}
          data-studio-session={id}
          className="size-8 rounded-full bg-po-deep"
          src={custom ?? bundled}
          onError={(event) => {
            const image = event.currentTarget;
            const current = image.getAttribute('src');
            if (current !== fallback) image.src = current === custom ? bundled : fallback;
          }}
        />
      ),
    };
  }
  const stations = sessions.map(station);
  const generalRows = workspaceId ? general.map(station) : [];
  const reduced = useReducedMotion();
  const active = useStore(sessionsStore, (state) => state.activeId);
  const attached = useStore(sessionsStore, (state) => !!selectedId && state.byId[selectedId]?.attach === 'attached');
  const streaming = useActiveSession((state) => state.streaming);
  const current = crew.find((row) => row.id === selectedId);
  const dormant = !!current?.dormant;
  const working = (id: string) =>
    !crew.find((row) => row.id === id)?.dormant &&
    (attention.get(id)?.tone === 'working' || (active === id && streaming));
  const audio = useCampAudio({
    floor,
    selectedId,
    idle: !!current && !working(current.id),
    dormant,
    ready: !!current && (dormant || (attached && active === selectedId)),
    covered: covered || blocked || hudCovered || !!rosterOpen || mapOpen,
  });
  function select(id: string) {
    audio.choose(id, true, working(id));
    navigate(id);
  }
  const [recovery, setRecovery] = useState(false);
  const [size, measure] = useState({ width: 1, height: 1, bottom: 0 });
  useLayoutEffect(() => {
    const node = floor.current!;
    function update() {
      const width = node.clientWidth,
        height = node.clientHeight;
      if (width && height) measure({ width, height, bottom: parseFloat(getComputedStyle(node).paddingBottom) || 0 });
    }
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [floor]);
  const { width, height, bottom } = size;
  const compact = width < 850;
  const dockHeight = 84 + bottom;
  const chatSize = compact
    ? Math.min(296, Math.floor((height - dockHeight) * 0.56))
    : Math.min(440, Math.round(width * 0.39));
  const homeSite = nearby?.length ? locations.get(nearby[0].id)?.site : undefined;
  const sceneSessions = (population.length ? population.map(station) : stations).map(
    ({ id, name, profileName, portrait, tone, status }, index) => {
      const session = (population.length ? population : sessions)[index];
      const running = !session.dormant && (tone === 'working' || (active === id && streaming));
      const card = attention.get(id)!;
      const approvals = card.groups.get('approval') ?? 0;
      const feedback =
        card.groups.get('feedback') ??
        Number(card.focusedDialog || (!approvals && !session.dormant && session.awaitingInput && card.waiting > 0));
      const cue = session.dormant ? 'zzz' : running ? (tone === 'working' ? status : 'Working') : undefined;
      const location = locations.get(id);
      const actor = actorName(session);
      const profile = profileName?.trim() ?? '';
      return {
        id,
        location: location ? { ...location, home: location.site === homeSite } : undefined,
        title: name,
        label: name,
        assistant: profile || 'Assistant',
        profile: actor === 'portrait' ? profile : actor,
        portrait,
        hasProfile: !!session.profile,
        running,
        speaking: !running && audio.speaking === id,
        cue,
        approvals,
        feedback,
      };
    },
  );
  return (
    <div
      ref={floor}
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      className="relative isolate h-full min-h-0 w-full overflow-hidden bg-po-deep text-po-text"
    >
      <JourneySceneView
        width={width}
        height={height}
        compact={compact}
        chatSize={chatSize}
        dockHeight={dockHeight}
        onRecovery={setRecovery}
        audio={audio}
        liveSignals
        desks={desks}
        preferences={{
          day: comfort.light === 'theme' ? !dark : comfort.light !== 'dusk',
          paused: comfort.paused,
          reduced: !motionDuration(comfort.motion, reduced),
        }}
        scenery={scenery}
        covered={covered || hudCovered || !!rosterOpen || mapOpen}
        blocked={blocked}
        sessions={sceneSessions}
        selected={sceneSessions.find((s) => s.id === selectedId) ?? null}
        select={select}
        onSelectCamp={(_site, sessionId) => {
          visit(sessionId);
          const targetCamp = camps.find((entry) => entry.members.some((member) => member.id === sessionId));
          if (targetCamp && targetCamp.id !== workspaceId) {
            onSelectWorkspace?.(targetCamp.id);
          }
        }}
        onSettings={onMore}
        onAnchorChange={setAnchor}
      />
      <StudioHud
        voiceMode={voiceMode}
        onVoiceTarget={onVoiceTarget}
        opening={!!selectedId && active !== selectedId}
        rail={rail}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        totals={totals}
        recovery={recovery}
        onHome={onHome}
        onMore={onMore}
        selectedId={selectedId}
        stations={stations}
        general={generalRows}
        onSelect={select}
        onCreate={onCreate}
        rosterOpen={rosterOpen}
        onRosterOpenChange={onRosterOpenChange}
        onCoveredChange={setHudCovered}
      />
      {!blocked && !covered && !hudCovered && !rosterOpen && (
        <WorldMap
          onAddWorkspace={rail.actions.openAddWorkspace}
          camps={camps}
          current={camp}
          open={mapOpen}
          setOpen={setMapOpen}
          visit={visit}
        />
      )}
      <StudioAnchor.Provider value={anchor}>{children}</StudioAnchor.Provider>
    </div>
  );
}
