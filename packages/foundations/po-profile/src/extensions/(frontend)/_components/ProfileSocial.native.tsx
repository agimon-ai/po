import { useLocale, useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FileIcon,
  fontOf,
  Input,
  KebabIcon,
  Label,
  LightbulbIcon,
  LockIcon,
  MessageIcon,
  Panel,
  PanelHeader,
  PlusIcon,
  SearchIcon,
  SendIcon,
  SparklesIcon,
  Switch,
  TargetIcon,
  TaskIcon,
  Textarea,
  UserIcon,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PERSONA_PRESETS } from '../../../constants/personaPresets';
import { PROFILE_BIO_MAX_CHARS } from '../../../constants/profileManagement';
import type {} from '../../../types/unistyles.native';
import {
  advancedSummary,
  personaPresetCopy,
  CHECK_IN_OPTIONS,
  DEFAULT_CHECK_IN_INTERVAL,
  checkInIntervalLabel,
  type CheckInIntervalId,
  type CheckInValues,
  deriveProfileHandle,
  type EditProfileValues,
  type NewProfileValues,
  objectiveTarget,
  type SaveResult,
  socialHandle,
  type SocialMemoryItem,
  type SocialProfileItem,
} from './profileSocialTypes';
import { ProfileFace, ProfileTileRows, type ProfileTileRowItem } from './ProfileTileRows.native';
import { profileFacts } from './profileViewTypes';

export { ProfileFace, ProfileTileRows, type ProfileTileRowItem };

export function AvatarStrip({
  profiles,
  selectedName,
  onSelect,
  onNew,
}: {
  profiles: readonly SocialProfileItem[];
  selectedName?: string;
  onSelect: (name: string) => void;
  onNew?: () => void;
}) {
  const t = useT();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip}>
      {profiles.map((profile) => {
        const isSelected = profile.name === selectedName;
        return (
          <Pressable
            key={profile.name}
            accessibilityRole="button"
            accessibilityState={{ selected: isSelected }}
            onPress={() => onSelect(profile.name)}
            style={styles.stripItem}
          >
            <ProfileFace profile={profile} size="strip" selected={isSelected} />
            <Text numberOfLines={1} style={isSelected ? styles.stripLabelActive : styles.stripLabel}>
              {profile.displayName}
            </Text>
          </Pressable>
        );
      })}
      {onNew ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('profile.ui.newProfile', 'New profile')}
          onPress={onNew}
          style={styles.stripItem}
        >
          <View style={styles.newCircle}>
            <PlusIcon size={20} color="dim" />
          </View>
          <Text style={styles.stripLabel}>{t('profile.ui.new', 'New')}</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

/** The screen's title row with the profile's overflow actions. */
export function ProfileTopBar({
  isDefault,
  onToggleDefault,
  onDelete,
}: {
  isDefault: boolean;
  onToggleDefault?: () => void;
  onDelete?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.topBar}>
      <Text style={styles.topBarTitle}>{t('profile.ui.profiles', 'Profiles')}</Text>
      {onToggleDefault || onDelete ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            variant="ghost"
            size="icon-md"
            accessibilityLabel={t('profile.ui.moreProfileActions', 'More profile actions')}
          >
            <KebabIcon size={18} color="hi" />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {onToggleDefault ? (
              <DropdownMenuItem onSelect={onToggleDefault}>
                {isDefault
                  ? t('profile.ui.clearDefault', 'Clear default')
                  : t('profile.ui.setAsDefault', 'Set as default')}
              </DropdownMenuItem>
            ) : null}
            {onDelete ? (
              <>
                {onToggleDefault ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  {t('profile.ui.deleteProfile', 'Delete profile')}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </View>
  );
}

export function ProfileHero({
  profile,
  isDefault,
  onMessage,
  messagePending = false,
  onEdit,
}: {
  profile: SocialProfileItem;
  isDefault: boolean;
  onMessage?: () => void;
  messagePending?: boolean;
  onEdit?: () => void;
}) {
  const t = useT();
  const isReadOnly = Boolean(profile.readOnlyReason);
  return (
    <Panel style={styles.heroPanel}>
      <View style={styles.heroHeader}>
        <ProfileFace profile={profile} size="hero" />
        <View style={styles.heroIdentity}>
          <Text style={styles.heroName}>{profile.displayName}</Text>
          <View style={styles.handleRow}>
            <Text style={styles.handleText}>{socialHandle(profile.name)}</Text>
            {isDefault ? (
              <Badge tone="green" size="xs">
                {t('profile.ui.default', 'Default')}
              </Badge>
            ) : null}
            {isReadOnly ? <Badge size="xs">{profile.source}</Badge> : null}
          </View>
        </View>
      </View>

      {profile.bio ? <Text style={styles.bioText}>{profile.bio}</Text> : null}

      <View style={styles.metaRow}>
        {profile.activeState === 'running' ? (
          <View style={styles.inlineRow}>
            <Dot tone="green" size="sm" pulse />
            <Text style={styles.metaStrong}>{t('profile.ui.activeNow', 'Active now')}</Text>
          </View>
        ) : isReadOnly ? null : (
          <Text style={styles.dimText}>{profile.source}</Text>
        )}
        {profile.nextCheckIn ? (
          <Text style={styles.dimText}>
            {t('profile.checkin.nextDot', '· Next {time}', { time: profile.nextCheckIn })}
          </Text>
        ) : null}
      </View>

      {profile.readOnlyReason ? (
        <View style={styles.readOnlyBanner}>
          <LockIcon size={14} color="dim" />
          <Text style={styles.readOnlyText}>{profile.readOnlyReason}</Text>
        </View>
      ) : null}

      {onMessage || (!isReadOnly && onEdit) ? (
        <View style={styles.actionRow}>
          {onMessage ? (
            <View style={styles.flexOne}>
              <Button
                variant="primary"
                size="lg"
                loading={messagePending}
                loadingLabel={t('profile.ui.startingAChat', 'Starting a chat')}
                onPress={onMessage}
              >
                <MessageIcon size={16} />
                {t('profile.ui.startChat', 'Start chat')}
              </Button>
            </View>
          ) : null}
          {!isReadOnly && onEdit ? (
            <View style={styles.flexOne}>
              <Button variant="outline" size="lg" onPress={onEdit}>
                {t('profile.ui.editProfile', 'Edit profile')}
              </Button>
            </View>
          ) : null}
        </View>
      ) : null}
    </Panel>
  );
}

function AboutSection({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <Panel>
      <PanelHeader style={styles.cardHeader}>
        <Text style={styles.cardTitle}>{title}</Text>
        {count ? <Text style={styles.dimText}>{count}</Text> : null}
      </PanelHeader>
      <View style={styles.cardBody}>{children}</View>
    </Panel>
  );
}

function AboutDisclosure({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Panel>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={styles.disclosureRow}
      >
        <View style={styles.disclosureText}>
          <Text style={styles.disclosureTitle}>{title}</Text>
          <Text numberOfLines={1} style={styles.dimText}>
            {summary}
          </Text>
        </View>
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
      </Pressable>
      {open ? children : null}
    </Panel>
  );
}

function LabelledText({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.workRow}>
      <Text style={styles.workLabel}>{label}</Text>
      <Text style={styles.bodyText}>{value}</Text>
    </View>
  );
}

export function AboutPanel({ profile }: { profile: SocialProfileItem; onEdit?: () => void }) {
  const t = useT();
  const locale = useLocale();
  const facts = profileFacts(profile, t).filter(([, value]) => value !== undefined);
  const styleText = profile.persona?.map((entry) => entry.text).join('\n\n');
  const playbookTitle = t('profile.ui.playbook', 'Playbook');
  const styleTitle = t('profile.ui.stylePersonality', 'Style & personality');
  return (
    <View style={styles.stack}>
      <AboutSection title={t('profile.ui.objectives', 'Objectives')} count={profile.objectives?.length}>
        {profile.objectives?.length ? (
          profile.objectives.map((objective, index) => {
            const { amount, when } = objectiveTarget(objective, locale, t);
            return (
              <View key={objective.id} style={[styles.aboutEntry, index > 0 && styles.dividerTop]}>
                <View>
                  <Text style={styles.cardTitle}>{objective.measure}</Text>
                  <Text style={styles.strongText}>{amount}</Text>
                  <Text style={styles.dimText}>{when}</Text>
                </View>
                <LabelledText label={t('profile.ui.doneWhen', 'Done when')} value={objective.doneCondition} />
                <LabelledText label={t('profile.ui.evidence', 'Evidence')} value={objective.requiredEvidence} />
              </View>
            );
          })
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<TargetIcon />}
            title={t('profile.ui.noObjectives', 'No objectives set')}
            description={t(
              'profile.ui.noObjectivesHelp',
              "Add objectives to this profile's file to show what it is measured on.",
            )}
          />
        )}
      </AboutSection>
      <AboutSection title={t('profile.ui.routines', 'Routines')} count={profile.routines?.length}>
        {profile.routines?.length ? (
          <>
            {profile.routines.map((routine, index) => (
              <View key={routine.id} style={[styles.aboutEntry, index > 0 && styles.dividerTop]}>
                <Text style={styles.cardTitle}>{routine.objective}</Text>
                <View style={styles.workRow}>
                  <Text style={styles.workLabel}>{t('profile.ui.checklist', 'Checklist')}</Text>
                  {routine.checks.map((check) => (
                    <Text key={check} style={styles.bodyText}>
                      • {check}
                    </Text>
                  ))}
                </View>
                {routine.kpis?.length ? (
                  <View style={styles.workRow}>
                    <Text style={styles.workLabel}>{t('profile.ui.kpiTargets', 'KPI targets')}</Text>
                    {routine.kpis.map((kpi) => (
                      <View key={kpi.id}>
                        <Text style={styles.bodyText}>
                          {kpi.action}: {t('profile.routine.dailyTarget', '{target} daily', { target: kpi.target })}
                        </Text>
                        <Text style={styles.dimText}>{kpi.timezone}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ))}
            <Text style={styles.dimText}>
              {t('profile.ui.routineHelp', 'Ask Po in Help to set up or change routines.')}
            </Text>
          </>
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<TaskIcon />}
            title={t('profile.ui.noRoutineAddedYet', 'No routine added yet.')}
            description={t('profile.ui.routineHelp', 'Ask Po in Help to set up or change routines.')}
          />
        )}
      </AboutSection>
      {profile.playbook ? (
        <AboutDisclosure title={playbookTitle} summary="AGENTS.md">
          <View style={styles.cardBody}>
            <Text style={styles.bodyText}>{profile.playbook}</Text>
          </View>
        </AboutDisclosure>
      ) : (
        <AboutSection title={playbookTitle}>
          <EmptyState
            size="compact"
            surface="plain"
            icon={<FileIcon />}
            title={t('profile.ui.noPlaybook', 'No playbook instructions yet.')}
            description={t(
              'profile.ui.noPlaybookHelp',
              'Add an AGENTS.md file next to this profile to give it instructions.',
            )}
          />
        </AboutSection>
      )}
      {styleText ? (
        <AboutDisclosure title={styleTitle} summary={profile.persona?.map(({ file }) => file).join(', ') ?? ''}>
          <View style={styles.cardBody}>
            <Text style={styles.bodyText}>{styleText}</Text>
          </View>
        </AboutDisclosure>
      ) : (
        <AboutSection title={styleTitle}>
          <Text style={styles.bodyText}>{t('profile.ui.usesYourStandardPoStyle', 'Uses your standard Po style.')}</Text>
        </AboutSection>
      )}
      {facts.length ? (
        <AboutDisclosure title={t('profile.ui.advancedSetup', 'Advanced setup')} summary={advancedSummary(profile, t)}>
          <View style={styles.dividerTop}>
            {facts.map(([label, value]) => (
              <View key={label} style={styles.factRow}>
                <Text style={styles.dimText}>{label}</Text>
                {label === t('profile.fact.checkins', 'Check-ins') ? (
                  <Badge tone="magenta">{value}</Badge>
                ) : (
                  <Text style={styles.factValue}>{value}</Text>
                )}
              </View>
            ))}
          </View>
        </AboutDisclosure>
      ) : null}
    </View>
  );
}

function IntervalChips({
  value,
  disabled = false,
  onChange,
}: {
  value: CheckInIntervalId;
  disabled?: boolean;
  onChange: (id: CheckInIntervalId) => void;
}) {
  const t = useT();
  return (
    <View style={styles.chipRow}>
      {CHECK_IN_OPTIONS.map((option) => {
        const active = value === option.id;
        return (
          <Pressable
            key={option.id}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ selected: active, disabled }}
            onPress={() => onChange(option.id)}
            style={[styles.chip, active ? styles.chipActive : styles.chipIdle]}
          >
            <Text style={active ? styles.chipTextActive : styles.chipTextIdle}>
              {checkInIntervalLabel(option.id, t)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function CheckInsPanel({
  profile,
  readOnly,
  onSave,
  onOpenChat,
}: {
  profile: SocialProfileItem;
  readOnly: boolean;
  onSave?: (values: CheckInValues) => SaveResult;
  onOpenChat?: () => void;
}) {
  const t = useT();
  const [enabled, setEnabled] = useState(profile.checkInEnabled);
  const [interval, setInterval] = useState<CheckInIntervalId>(profile.checkInInterval ?? DEFAULT_CHECK_IN_INTERVAL);
  const [prompt, setPrompt] = useState(profile.checkInPrompt ?? 'Check in on open work');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const changed = () => {
    setDirty(true);
    setSaved(false);
    setError(undefined);
  };
  const save = async () => {
    setSaving(true);
    const failure = onSave ? await onSave({ enabled, interval, prompt: prompt.trim() }) : undefined;
    setSaving(false);
    setError(failure);
    if (failure) return;
    setDirty(false);
    setSaved(true);
  };
  const saveButton = (
    <Button
      variant={dirty ? 'primary' : 'outline'}
      size="sm"
      disabled={!dirty}
      loading={saving}
      loadingLabel={t('profile.ui.savingCheckIns', 'Saving check-ins')}
      onPress={() => void save()}
    >
      {t('profile.ui.save', 'Save')}
    </Button>
  );
  return (
    <View style={styles.stack}>
      {profile.activeSummary ? (
        <Panel style={styles.activeBanner}>
          <View style={styles.inlineRow}>
            <Dot
              tone={profile.activeState === 'running' ? 'green' : 'neutral'}
              size="md"
              pulse={profile.activeState === 'running'}
            />
            <Text style={styles.strongText}>{profile.activeSummary}</Text>
          </View>
          {onOpenChat ? (
            <Button variant="outline" size="sm" onPress={onOpenChat}>
              {t('profile.ui.openChat', 'Open chat')}
            </Button>
          ) : null}
        </Panel>
      ) : null}
      <Panel style={styles.cardBody}>
        <View style={styles.switchRow}>
          <View style={styles.switchText}>
            <Text style={styles.cardTitle}>{t('profile.ui.automaticCheckIns', 'Automatic check-ins')}</Text>
            <Text style={styles.dimText}>
              {enabled
                ? t('profile.ui.wakesUpOnScheduleToReviewOpenWork', 'Wakes up on schedule to review open work.')
                : t(
                    'profile.ui.defaultFallbackCheckIn',
                    'Use fallback period (1h) in assistant sessions unless standing routines cover the day.',
                  )}
            </Text>
          </View>
          <Switch
            accessibilityLabel={t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
            value={enabled}
            disabled={readOnly}
            onValueChange={(next) => {
              setEnabled(next);
              changed();
            }}
          />
        </View>
        {enabled ? (
          <>
            <View style={styles.fieldGroup}>
              <Label>{t('profile.ui.howOften', 'How often')}</Label>
              <IntervalChips
                value={interval}
                disabled={readOnly}
                onChange={(id) => {
                  setInterval(id);
                  changed();
                }}
              />
            </View>
            <View style={styles.fieldGroup}>
              <Label>{t('profile.ui.whatToCheck', 'What to check')}</Label>
              <Input
                value={prompt}
                disabled={readOnly}
                placeholder={t('profile.ui.checkInOnOpenWork', 'Check in on open work')}
                onChangeText={(text) => {
                  setPrompt(text);
                  changed();
                }}
              />
            </View>
            <View style={[styles.checkInFooter, styles.dividerTop]}>
              <View style={styles.nextPill}>
                <CalendarIcon size={14} color="magenta" />
                <Text style={styles.nextPillText}>
                  {t('profile.checkin.nextShort', 'Next: {time}', {
                    time: profile.nextCheckIn ?? t('profile.checkin.afterChat', 'after the next chat'),
                  })}
                </Text>
              </View>
              {readOnly ? null : saveButton}
            </View>
          </>
        ) : !readOnly && dirty ? (
          <View style={[styles.checkInFooter, styles.dividerTop]}>
            <View />
            {saveButton}
          </View>
        ) : null}
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
        {saved ? <Text style={styles.savedText}>{t('profile.ui.saved', 'Saved')}</Text> : null}
      </Panel>
    </View>
  );
}

export function MemoryPanel({
  profile,
  items,
  error,
  loading = false,
  onRetry,
  onRemember,
  onForget,
}: {
  profile: Pick<SocialProfileItem, 'displayName'>;
  items: readonly SocialMemoryItem[];
  /** The list could not be loaded; the list and search are hidden so it never reads as empty. */
  error?: string;
  loading?: boolean;
  onRetry?: () => void;
  onRemember: (text: string, editingId?: string) => SaveResult;
  onForget: (id: string) => SaveResult;
}) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string>();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const filtered = items.filter((item) => item.text.toLowerCase().includes(query.trim().toLowerCase()));
  const remember = async () => {
    const text = draft.trim();
    if (!text || saving) return;
    setSaving(true);
    const problem = await onRemember(text, editingId);
    setSaving(false);
    setFailure(problem);
    if (problem) return;
    setDraft('');
    setEditingId(undefined);
  };
  return (
    <View style={styles.stack}>
      <Panel style={styles.composerRow}>
        <View style={styles.flexOne}>
          <Input
            value={draft}
            onChangeText={setDraft}
            accessibilityLabel={t('profile.memory.tell', 'Tell {name} something to remember', {
              name: profile.displayName,
            })}
            placeholder={t('profile.memory.tellPlaceholder', 'Tell {name} something to remember...', {
              name: profile.displayName,
            })}
          />
        </View>
        <Button
          variant="primary"
          size="sm"
          disabled={!draft.trim()}
          loading={saving}
          loadingLabel={t('profile.ui.savingMemory', 'Saving memory')}
          onPress={() => void remember()}
        >
          {editingId ? t('profile.ui.save', 'Save') : t('profile.ui.remember', 'Remember')}
        </Button>
      </Panel>
      {failure ? <Text style={styles.errorText}>{failure}</Text> : null}
      {error ? (
        <EmptyState
          tone="error"
          title={t('profile.ui.couldnTLoadMemories', "Couldn't load memories")}
          description={error}
          action={onRetry ? { label: t('profile.ui.retry', 'Retry'), onAction: onRetry } : undefined}
        />
      ) : loading ? (
        <Text accessibilityRole="progressbar" style={styles.dimText}>
          {t('profile.ui.loadingMemories', 'Loading memories…')}
        </Text>
      ) : (
        <>
          <View style={styles.searchWrap}>
            <Input
              value={query}
              onChangeText={setQuery}
              accessibilityLabel={t('profile.ui.searchMemories', 'Search memories')}
              placeholder={
                items.length === 1
                  ? t('profile.memory.searchOne', 'Search {count} memory...', { count: items.length })
                  : t('profile.memory.searchMany', 'Search {count} memories...', { count: items.length })
              }
              style={styles.searchInput}
            />
            <View pointerEvents="none" style={styles.searchIcon}>
              <SearchIcon size={15} color="dim" />
            </View>
          </View>
          {filtered.length ? (
            filtered.map((item) => (
              <Panel key={item.id} style={styles.memoryCard}>
                <View style={styles.flexOne}>
                  <Text style={styles.bodyText}>{item.text}</Text>
                  <Text style={styles.dimText}>
                    {item.origin === 'user'
                      ? t('profile.ui.addedByYou', 'Added by you')
                      : t('profile.ui.learned', 'Learned')}{' '}
                    · {item.age}
                  </Text>
                </View>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    variant="ghost"
                    size="icon"
                    accessibilityLabel={t('profile.ui.memoryActions', 'Memory actions')}
                  >
                    <KebabIcon size={16} color="dim" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem
                      onSelect={() => {
                        setDraft(item.text);
                        setEditingId(item.id);
                      }}
                    >
                      {t('profile.ui.edit', 'Edit')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => void onForget(item.id).then(setFailure)}>
                      {t('profile.ui.forget', 'Forget')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Panel>
            ))
          ) : (
            <EmptyState
              icon={query ? <SearchIcon size={20} /> : <LightbulbIcon size={20} />}
              title={
                query
                  ? t('profile.ui.noMatchingMemories', 'No matching memories')
                  : t('profile.ui.nothingSavedYet', 'Nothing saved yet')
              }
              description={
                query
                  ? t('profile.ui.tryAShorterSearchTerm', 'Try a shorter search term.')
                  : t('profile.memory.help', 'Notes you add above help {name} keep track of how you like to work.', {
                      name: profile.displayName,
                    })
              }
              secondaryAction={
                query ? { label: t('profile.ui.clearSearch', 'Clear search'), onAction: () => setQuery('') } : undefined
              }
            />
          )}
        </>
      )}
    </View>
  );
}

function vibeIcon(id: string) {
  if (id === 'focused') return <CheckIcon size={15} color="green" />;
  if (id === 'friendly') return <UserIcon size={15} color="green" />;
  if (id === 'creative') return <SparklesIcon size={15} color="green" />;
  if (id === 'persuasive') return <SendIcon size={15} color="green" />;
  return <LightbulbIcon size={15} color="green" />;
}

function Disclosure({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={onToggle}
      style={styles.disclosureBox}
    >
      <Text style={styles.strongText}>{label}</Text>
      {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
    </Pressable>
  );
}

export function EditProfileForm({
  profile,
  values,
  onChange,
  showConflict = false,
  onReload,
  error,
}: {
  profile: SocialProfileItem;
  values: EditProfileValues;
  onChange: (values: EditProfileValues) => void;
  showConflict?: boolean;
  onReload?: () => void;
  error?: string;
}) {
  const t = useT();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const set = (key: keyof EditProfileValues) => (text: string) => onChange({ ...values, [key]: text });
  return (
    <View style={styles.cardBody}>
      {showConflict ? (
        <View style={styles.conflictBanner}>
          <Text style={styles.strongText}>{t('profile.ui.fileChangedElsewhere', 'File changed elsewhere.')}</Text>
          <Text style={styles.dimText}>
            {t(
              'profile.ui.yourDraftIsStillHereReloadLatestBeforeSaving',
              'Your draft is still here. Reload latest before saving.',
            )}
          </Text>
          <Button variant="outline" size="sm" onPress={onReload}>
            {t('profile.ui.reloadLatest', 'Reload latest')}
          </Button>
        </View>
      ) : null}
      <View style={styles.heroHeader}>
        <ProfileFace profile={{ ...profile, displayName: values.displayName || profile.displayName }} size="strip" />
        <View style={styles.flexOne}>
          <Label>{t('profile.ui.name', 'Name')}</Label>
          <Input value={values.displayName} maxLength={80} onChangeText={set('displayName')} />
          <Text style={styles.handleText}>{socialHandle(profile.name)}</Text>
        </View>
      </View>
      <View style={styles.fieldGroup}>
        <Label>{t('profile.ui.shortBio', 'Short bio')}</Label>
        <Input value={values.bio} maxLength={PROFILE_BIO_MAX_CHARS} onChangeText={set('bio')} />
      </View>
      <View style={styles.fieldGroup}>
        <Label>{t('profile.ui.stylePersonality', 'Style & personality')}</Label>
        <Textarea value={values.style} onChangeText={set('style')} />
      </View>
      <View style={styles.fieldGroup}>
        <Label>{t('profile.ui.playbook', 'Playbook')}</Label>
        <Textarea value={values.routine} onChangeText={set('routine')} />
      </View>
      <Disclosure
        label={t('profile.ui.voiceAdvanced', 'Voice & advanced')}
        open={advancedOpen}
        onToggle={() => setAdvancedOpen((open) => !open)}
      />
      {advancedOpen ? (
        <>
          <View style={styles.fieldGroup}>
            <Label>{t('profile.ui.voice', 'Voice')}</Label>
            <Input
              value={values.voice}
              placeholder={t('profile.ui.systemDefault', 'System default')}
              onChangeText={set('voice')}
            />
          </View>
          <View style={styles.fieldGroup}>
            <Label>{t('profile.ui.rate80To500', 'Rate (80 to 500)')}</Label>
            <Input
              value={values.voiceRate}
              placeholder="175"
              keyboardType="number-pad"
              onChangeText={set('voiceRate')}
            />
          </View>
          <View style={styles.fieldGroup}>
            <Label>{t('profile.ui.startingDomains', 'Starting domains')}</Label>
            {/* no-untranslated-jsx: ignore - Example domain identifiers are technical input values. */}
            <Input value={values.domains} placeholder="development, docs" onChangeText={set('domains')} />
          </View>
        </>
      ) : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
    </View>
  );
}

export function NewProfileForm({
  values,
  onChange,
  error,
}: {
  values: NewProfileValues;
  onChange: (values: NewProfileValues) => void;
  error?: string;
}) {
  const t = useT();
  const [setupOpen, setSetupOpen] = useState(false);
  return (
    <View style={styles.cardBody}>
      <View style={styles.heroHeader}>
        <ProfileFace
          profile={{ displayName: values.displayName || t('profile.ui.new', 'New'), avatarTint: 'teal' }}
          size="strip"
        />
        <View style={styles.flexOne}>
          <Label>{t('profile.ui.name', 'Name')}</Label>
          <Input
            value={values.displayName}
            maxLength={80}
            // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
            placeholder="Nova"
            onChangeText={(displayName) =>
              onChange({ ...values, displayName, alias: deriveProfileHandle(displayName) })
            }
          />
          <Text style={styles.handleText}>@{values.alias}</Text>
        </View>
      </View>
      <View style={styles.fieldGroup}>
        <Label>{t('profile.ui.vibe', 'Vibe')}</Label>
        <View style={styles.vibeGrid}>
          {PERSONA_PRESETS.map((item) => {
            const active = values.preset === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => onChange({ ...values, preset: item.id })}
                style={[styles.vibeCard, active ? styles.vibeCardActive : styles.vibeCardIdle]}
              >
                <View style={styles.inlineRow}>
                  {vibeIcon(item.id)}
                  <Text style={styles.strongText}>{personaPresetCopy(item.id, t)?.label ?? item.label}</Text>
                </View>
                <Text style={styles.vibeDesc}>{personaPresetCopy(item.id, t)?.description ?? item.description}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <Disclosure
        label={t('profile.ui.setUpPlaybookCheckIns', 'Set up playbook & check-ins')}
        open={setupOpen}
        onToggle={() => setSetupOpen((open) => !open)}
      />
      {setupOpen ? (
        <>
          <View style={styles.fieldGroup}>
            <Label>{t('profile.ui.playbookOptional', 'Playbook (optional)')}</Label>
            <Textarea
              value={values.routine}
              placeholder={t('profile.ui.playbookExample', 'Link to the original issue in each review...')}
              onChangeText={(routine) => onChange({ ...values, routine })}
            />
          </View>
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.strongText}>{t('profile.ui.automaticCheckIns', 'Automatic check-ins')}</Text>
              <Text style={styles.dimText}>
                {values.checkIn
                  ? t('profile.ui.wakesUpOnScheduleToReviewOpenWork', 'Wakes up on schedule to review open work.')
                  : t('profile.ui.onlyRespondsWhenYouMessageFirst', 'Only responds when you message first.')}
              </Text>
            </View>
            <Switch
              accessibilityLabel={t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
              value={values.checkIn !== undefined}
              onValueChange={(next) => onChange({ ...values, checkIn: next ? DEFAULT_CHECK_IN_INTERVAL : undefined })}
            />
          </View>
          {values.checkIn ? (
            <IntervalChips value={values.checkIn} onChange={(checkIn) => onChange({ ...values, checkIn })} />
          ) : null}
        </>
      ) : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
    </View>
  );
}

export function DeleteProfileDialog({
  profile,
  open,
  onOpenChange,
  onConfirm,
}: {
  profile: Pick<SocialProfileItem, 'name' | 'displayName'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => SaveResult;
}) {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<string>();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setFailure(undefined);
        onOpenChange(next);
      }}
    >
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle>{t('profile.delete.title', 'Delete {name}?', { name: profile.displayName })}</DialogTitle>
          <DialogDescription>
            {t(
              'profile.delete.description',
              'This removes {handle}, its local files and its memory from this computer. Past chat transcripts stay untouched.',
              { handle: socialHandle(profile.name) },
            )}
          </DialogDescription>
        </DialogHeader>
        {failure ? <Text style={styles.errorText}>{failure}</Text> : null}
        <DialogFooter>
          <Button variant="outline" onPress={() => onOpenChange(false)}>
            {t('profile.ui.cancel', 'Cancel')}
          </Button>
          <Button
            variant="danger"
            loading={deleting}
            loadingLabel={t('profile.ui.deletingProfile', 'Deleting profile')}
            onPress={async () => {
              setDeleting(true);
              const problem = await onConfirm();
              setDeleting(false);
              setFailure(problem);
            }}
          >
            {t('profile.ui.deleteProfile', 'Delete profile')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: {
    gap: theme.spacing(3.5),
  },
  flexOne: {
    flex: 1,
    minWidth: 0,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  topBarTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  strip: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(4),
    paddingVertical: theme.spacing(1),
  },
  stripItem: {
    alignItems: 'center',
    gap: theme.spacing(1.5),
    width: 60,
  },
  stripLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  stripLabelActive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  newCircle: {
    width: 46,
    height: 46,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    alignItems: 'center',
    justifyContent: 'center',
  },
  faceWrap: {
    position: 'relative',
    flexShrink: 0,
  },
  faceCircle: (tint: SocialProfileItem['avatarTint'], side: number) => ({
    width: side,
    height: side,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors[`tint-${tint}`],
  }),
  faceImage: {
    width: '100%',
    height: '100%',
    borderRadius: theme.borderRadius.full,
  },
  faceHeroRing: {
    borderWidth: 3,
    borderColor: theme.colors.panel,
  },
  faceSelectedRing: {
    borderWidth: 2,
    borderColor: theme.colors.green,
  },
  faceIdleRing: {
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  faceInitialsHero: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  faceInitialsStrip: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  liveDot: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    borderWidth: 2,
    borderColor: theme.colors.panel,
  },
  lockBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.panel,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroPanel: {
    padding: theme.spacing(4),
    gap: theme.spacing(3),
  },
  heroHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3.5),
  },
  heroIdentity: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing(1),
  },
  heroName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  handleRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  handleText: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  bioText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  metaStrong: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
  },
  readOnlyBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2.5),
    borderRadius: theme.borderRadius.DEFAULT,
    backgroundColor: theme.colors.deep,
  },
  readOnlyText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  actionRow: {
    flexDirection: 'row',
    gap: theme.spacing(2.5),
  },
  tabsList: {
    paddingVertical: theme.spacing(0.5),
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  cardTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  sheetCard: {
    overflow: 'hidden',
  },
  sheetTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  cardBody: {
    padding: theme.spacing(4),
    gap: theme.spacing(3.5),
  },
  aboutEntry: {
    gap: theme.spacing(2.5),
  },
  workRow: {
    gap: theme.spacing(1),
  },
  workLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.dim,
  },
  bodyText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  strongText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  dimText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  dividerTop: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
    paddingTop: theme.spacing(3),
  },
  disclosureRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  disclosureText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing(0.5),
  },
  disclosureTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  disclosureBox: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3.5),
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  factRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  factValue: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  activeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
  },
  switchText: {
    flex: 1,
    gap: theme.spacing(0.5),
  },
  fieldGroup: {
    gap: theme.spacing(1.5),
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(2),
  },
  chip: {
    flexGrow: 1,
    minWidth: 44,
    minHeight: 44,
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(2),
  },
  chipActive: {
    backgroundColor: theme.colors['tint-magenta'],
    borderColor: theme.colors['edge-magenta'],
  },
  chipIdle: {
    backgroundColor: theme.colors.panel,
    borderColor: theme.colors['border-soft'],
  },
  chipTextActive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.magenta,
  },
  chipTextIdle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.dim,
  },
  checkInFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2.5),
  },
  nextPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(2.5),
    paddingVertical: theme.spacing(1.5),
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  nextPillText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.magenta,
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2.5),
  },
  searchWrap: {
    justifyContent: 'center',
  },
  searchInput: {
    paddingLeft: theme.spacing(8),
  },
  searchIcon: {
    position: 'absolute',
    left: theme.spacing(3),
  },
  memoryCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    padding: theme.spacing(3.5),
  },
  vibeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(2.5),
  },
  vibeCard: {
    flexGrow: 1,
    flexBasis: '45%',
    minHeight: 76,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    padding: theme.spacing(3),
    gap: theme.spacing(1.5),
  },
  vibeCardActive: {
    borderColor: theme.colors.green,
    backgroundColor: theme.colors['tint-green'],
  },
  vibeCardIdle: {
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  vibeDesc: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
  tileRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  savedText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.green,
  },
  conflictBanner: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors['edge-yellow'],
    backgroundColor: theme.colors['tint-yellow'],
  },
  footerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
}));
