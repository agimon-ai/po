import {
  AnnotationSurface,
  Button,
  CheckIcon,
  FitIcon,
  fontOf,
  MinusIcon,
  PlayCircleIcon,
  PlusIcon,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
  TrashIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useRef, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AuthorStoryFrame } from '../_lib/authorStoryFrame.native';
import { AuthorCanvasToolPicker, TOOLS } from './AuthorCanvasToolPicker.native';
import { AuthorDocumentView, type AuthorDocumentViewProps, type AuthorNote } from './AuthorDocumentView.native';

const meta = {
  title: 'Native/Author/AuthorDocumentView',
  component: AuthorDocumentView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

// A fixed mock landing page, so the target renders the same every time.
const PAGE = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="750" height="1000" viewBox="0 0 750 1000">
  <rect width="750" height="1000" fill="#f4f1ea"/>
  <rect x="40" y="40" width="160" height="28" rx="6" fill="#1f6f5c"/>
  <rect x="520" y="44" width="190" height="20" rx="4" fill="#c9c3b6"/>
  <rect x="40" y="150" width="560" height="56" rx="6" fill="#2b2a28"/>
  <rect x="40" y="226" width="420" height="56" rx="6" fill="#2b2a28"/>
  <rect x="40" y="320" width="600" height="18" rx="4" fill="#8d877b"/>
  <rect x="40" y="350" width="520" height="18" rx="4" fill="#8d877b"/>
  <rect x="40" y="420" width="220" height="64" rx="32" fill="#1f6f5c"/>
  <rect x="40" y="560" width="670" height="380" rx="16" fill="#d9e6df"/>
  <circle cx="375" cy="750" r="90" fill="#1f6f5c" opacity="0.35"/>
</svg>`,
)}`;

const IMAGE: AuthorDocumentViewProps['body'] = { kind: 'image', uri: PAGE, aspectRatio: 0.75 };
const NOTES: AuthorDocumentViewProps['notes'] = [
  { id: 'n1', x: 0.42, y: 0.19, text: 'Shorten the headline to one line.' },
  { id: 'n2', x: 0.2, y: 0.45, text: 'Make the button say "Start free".' },
];
const TEXT = {
  kind: 'text',
  text: '# Launch notes\n\nPo now opens your files on the phone.\nMark what should change and send it to the agent.\n\n- Images and text first\n- Spreadsheets and slides next\n',
} satisfies AuthorDocumentViewProps['body'];

const base: AuthorDocumentViewProps = {
  name: 'landing-hero.png',
  body: IMAGE,
  notes: NOTES,
  status: { state: 'idle' },
};

export const Playground = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} selectedId="n1" />
    </AuthorStoryFrame>
  ),
};
export const Light = {
  render: () => (
    <AuthorStoryFrame scheme="light">
      <AuthorDocumentView {...base} selectedId="n1" />
    </AuthorStoryFrame>
  ),
};
export const Empty = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} notes={[]} />
    </AuthorStoryFrame>
  ),
};
export const WritingNote = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} draft={{ x: 0.5, y: 0.75, text: 'Use the product photo here' }} />
    </AuthorStoryFrame>
  ),
};
export const Sending = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} status={{ state: 'sending' }} />
    </AuthorStoryFrame>
  ),
};
export const Sent = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} status={{ state: 'sent' }} />
    </AuthorStoryFrame>
  ),
};
export const SendFailed = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} status={{ state: 'failed', message: 'the connection dropped.' }} />
    </AuthorStoryFrame>
  ),
};
export const OpenElsewhere = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} ownedElsewhere />
    </AuthorStoryFrame>
  ),
};
export const TextDocument = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView
        {...base}
        name="launch-notes.md"
        body={TEXT}
        notes={[{ id: 't1', x: 0.6, y: 0.3, text: 'Say "files and images", not just files.' }]}
      />
    </AuthorStoryFrame>
  ),
};
export const TextDocumentLight = {
  render: () => (
    <AuthorStoryFrame scheme="light">
      <AuthorDocumentView {...base} name="launch-notes.md" body={TEXT} notes={[]} />
    </AuthorStoryFrame>
  ),
};

function EditingMarkdownStory({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  const [text, setText] = useState(TEXT.text);
  return (
    <AuthorStoryFrame scheme={scheme}>
      <AuthorDocumentView
        {...base}
        name="launch-notes.md"
        body={TEXT}
        notes={[]}
        edit={{ text, saving: false }}
        onEditChange={setText}
      />
    </AuthorStoryFrame>
  );
}
export const EditingText = {
  render: () => <EditingMarkdownStory />,
};
export const EditingTextLight = {
  render: () => <EditingMarkdownStory scheme="light" />,
};
export const StaleTextEdit = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView
        {...base}
        name="launch-notes.md"
        body={TEXT}
        notes={[]}
        edit={{
          text: TEXT.text,
          saving: false,
          error: 'This file changed elsewhere. Keep your edits and reopen it before saving.',
        }}
      />
    </AuthorStoryFrame>
  ),
};
// Save hit a newer file: Save is off, and the person copies their edits or reloads.
function TextConflictStory({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  return (
    <AuthorStoryFrame scheme={scheme}>
      <AuthorDocumentView
        {...base}
        name="launch-notes.md"
        body={TEXT}
        notes={[]}
        edit={{ text: TEXT.text, saving: false, conflict: true, error: 'Conflict' }}
        onEditCopy={noop}
        onEditReload={noop}
      />
    </AuthorStoryFrame>
  );
}
export const TextEditConflict = { render: () => <TextConflictStory /> };
export const TextEditConflictLight = { render: () => <TextConflictStory scheme="light" /> };

const RECTANGLE: AuthorDocumentViewProps['notes'] = [
  {
    id: 'rectangle',
    x: 0.1,
    y: 0.1,
    text: 'Keep the headline and button in this crop.',
    points: [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.5 },
      { x: 0.1, y: 0.5 },
      { x: 0.1, y: 0.1 },
    ],
  },
];
const noop = () => {};
export const MarkTools = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} notes={RECTANGLE} selectedId="rectangle" onDraw={noop} onCrop={noop} />
    </AuthorStoryFrame>
  ),
};
export const MarkToolsLight = {
  render: () => (
    <AuthorStoryFrame scheme="light">
      <AuthorDocumentView {...base} notes={RECTANGLE} selectedId="rectangle" onDraw={noop} onCrop={noop} />
    </AuthorStoryFrame>
  ),
};
export const CropPreview = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView
        {...base}
        notes={RECTANGLE}
        edit={{ image: { uri: PAGE, aspectRatio: 0.75 }, saving: false }}
      />
    </AuthorStoryFrame>
  ),
};
export const StorageUnavailable = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView
        {...base}
        storageMessage="Couldn't store these notes on this device. Keep this tab open until they are sent."
      />
    </AuthorStoryFrame>
  ),
};
const SOURCE_SHA = 'a'.repeat(64);
const SOURCE_NOTE: AuthorDocumentViewProps['notes'] = [
  {
    id: 'source-range',
    x: 0.5,
    y: 0.5,
    text: 'Say files and images here.',
    sourceSha256: SOURCE_SHA,
    textRange: { startOffset: TEXT.text.indexOf('Po now'), endOffset: TEXT.text.indexOf('Mark what') - 1 },
  },
];
export const SourceRangeNote = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView {...base} name="launch-notes.md" body={TEXT} sourceSha256={SOURCE_SHA} notes={SOURCE_NOTE} />
    </AuthorStoryFrame>
  ),
};
export const SourceRangeNoteLight = {
  render: () => (
    <AuthorStoryFrame scheme="light">
      <AuthorDocumentView {...base} name="launch-notes.md" body={TEXT} sourceSha256={SOURCE_SHA} notes={SOURCE_NOTE} />
    </AuthorStoryFrame>
  ),
};

export const VideoFrame = {
  render: () => (
    <AuthorStoryFrame>
      <AuthorDocumentView
        {...base}
        name="launch-demo.mp4"
        body={{ kind: 'video' }}
        nativeContent={
          <Image source={{ uri: PAGE }} style={{ width: '100%', aspectRatio: 0.75 }} resizeMode="contain" />
        }
        notes={[{ id: 'frame-note', x: 0.4, y: 0.3, timeSeconds: 12.5, text: 'Hold this moment a little longer.' }]}
        timeSeconds={12.5}
        onResumeVideo={noop}
      />
    </AuthorStoryFrame>
  ),
};

function CanvasStory({ scheme = 'dark', review = false }: { scheme?: 'light' | 'dark'; review?: boolean }) {
  const sequence = useRef(0);
  const [history, setHistory] = useState<{ past: AuthorNote[][]; notes: AuthorNote[]; future: AuthorNote[][] }>({
    past: [],
    notes: [...NOTES],
    future: [],
  });
  const update = (change: (notes: AuthorNote[]) => AuthorNote[]) =>
    setHistory((current) => ({
      past: [...current.past, current.notes].slice(-50),
      notes: change(current.notes),
      future: [],
    }));
  const [selectedId, setSelectedId] = useState(review ? 'n1' : undefined);
  return (
    <AuthorStoryFrame scheme={scheme}>
      <AuthorDocumentView
        {...base}
        notes={history.notes}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onAddMark={(mark) => {
          sequence.current += 1;
          update((notes) => [...notes, { ...mark, id: `story-${sequence.current}` }]);
        }}
        onNoteChange={(id, text) => update((notes) => notes.map((note) => (note.id === id ? { ...note, text } : note)))}
        onDelete={(id) => update((notes) => notes.filter((note) => note.id !== id))}
        onClearMarks={() => update(() => [])}
        canUndo={!!history.past.length}
        canRedo={!!history.future.length}
        onUndo={() =>
          setHistory((current) =>
            !current.past.length
              ? current
              : {
                  past: current.past.slice(0, -1),
                  notes: current.past.at(-1)!,
                  future: [current.notes, ...current.future],
                },
          )
        }
        onRedo={() =>
          setHistory((current) =>
            !current.future.length
              ? current
              : { past: [...current.past, current.notes], notes: current.future[0]!, future: current.future.slice(1) },
          )
        }
        onSend={noop}
      />
    </AuthorStoryFrame>
  );
}

export const CanvasStudio = { render: () => <CanvasStory /> };
export const CanvasStudioLight = { render: () => <CanvasStory scheme="light" /> };
export const CanvasReview = { render: () => <CanvasStory review /> };
export const CanvasReviewLight = { render: () => <CanvasStory scheme="light" review /> };
// Marks made on an earlier version of the picture are held back, with one way to clear them.
function StaleMarksStory({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  return (
    <AuthorStoryFrame scheme={scheme}>
      <AuthorDocumentView
        {...base}
        sourceSha256={SOURCE_SHA}
        notes={NOTES.map((note, index) => ({ ...note, sourceSha256: index === 0 ? 'b'.repeat(64) : SOURCE_SHA }))}
        selectedId={NOTES[0]?.id}
        onRemoveNotes={noop}
        onSend={noop}
      />
    </AuthorStoryFrame>
  );
}
export const CanvasStaleMarks = { render: () => <StaleMarksStory /> };
export const CanvasStaleMarksLight = { render: () => <StaleMarksStory scheme="light" /> };

// The real toolbar; renders approved 2026-11-10 (tmp/design-evidence/author-native-canvas-2026-11-10,
// approved-render-*.png). CanvasStudio exercises live marking, undo and review.
function ToolPickerTarget({
  scheme = 'dark',
  open = false,
  sending = false,
  canMark = true,
  initialTool = 'move',
}: {
  scheme?: 'light' | 'dark';
  open?: boolean;
  sending?: boolean;
  canMark?: boolean;
  initialTool?: (typeof TOOLS)[number]['id'];
}) {
  const [tool, setTool] = useState(initialTool);
  const [review, setReview] = useState(false);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0, zoom: 1, originX: 0, originY: 0 });
  const width = Math.min(area.width, area.height * 0.75);
  const height = width / 0.75;
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={picker.screen}>
        <View style={picker.canvas} onLayout={(event) => setArea(event.nativeEvent.layout)}>
          {width > 0 && height > 0 ? (
            <View style={{ width, height }}>
              <AnnotationSurface
                accessibilityLabel="landing-hero.png"
                zoomable={!sending}
                navigation={tool === 'move' && !sending}
                viewport={viewport}
                onViewportChange={setViewport}
                marks={NOTES.map((note, index) => ({ ...note, label: String(index + 1) }))}
              >
                <Image source={{ uri: PAGE }} style={{ width, height }} resizeMode="contain" />
              </AnnotationSurface>
            </View>
          ) : null}
          <View style={picker.pill}>
            <Button size="icon-md" variant="ghost" accessibilityLabel="Zoom out" disabled>
              <MinusIcon />
            </Button>
            <Text style={picker.meta}>{Math.round(viewport.zoom * 100)}%</Text>
            <Button size="icon-md" variant="ghost" accessibilityLabel="Zoom in" disabled={sending}>
              <PlusIcon />
            </Button>
            <View style={picker.pillDivider} />
            <Button size="md" variant="ghost" disabled={sending}>
              <FitIcon />
              Fit
            </Button>
          </View>
        </View>
        <View style={picker.dock}>
          <AuthorCanvasToolPicker
            value={tool}
            onValueChange={setTool}
            disabled={sending}
            canMark={canMark}
            canUndo
            marks={NOTES.length}
            onClearMarks={noop}
            defaultOpen={open}
          />
          <View style={picker.row}>
            <Text style={[picker.meta, picker.grow]}>2 marks · original unchanged</Text>
            <Button size="lg" variant="primary" disabled={sending} onPress={() => setReview(true)}>
              Review & send
            </Button>
          </View>
        </View>
        <Sheet open={review} onOpenChange={setReview}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>Review your marks</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>
                Tool-picker preview. Canvas marking and feedback submission are not connected.
              </SheetDescription>
              {NOTES.map((note, index) => (
                <Text key={note.id} style={picker.label}>
                  {index + 1}. {note.text}
                </Text>
              ))}
              <Button variant="outline" onPress={() => setReview(false)}>
                Keep marking
              </Button>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </AuthorStoryFrame>
  );
}

export const ToolPicker = { render: () => <ToolPickerTarget /> };
export const ToolPickerLight = { render: () => <ToolPickerTarget scheme="light" /> };
export const ToolPickerOpen = { render: () => <ToolPickerTarget open /> };
export const ToolPickerOpenLight = { render: () => <ToolPickerTarget scheme="light" open /> };
export const ToolPickerReadOnly = { render: () => <ToolPickerTarget canMark={false} open /> };
export const ToolPickerSending = { render: () => <ToolPickerTarget sending /> };
export const ToolPickerErase = { render: () => <ToolPickerTarget initialTool="erase" /> };

// Design concepts for the rest of the canvas, awaiting approval: nothing below is wired.
// The header mimics the host stack header that panels fill through `setTabHeader` (subtitle + one action).
function ConceptHeader({ title, subtitle, working = false }: { title: string; subtitle: string; working?: boolean }) {
  return (
    <View style={concept.header}>
      <Text style={concept.back}>‹</Text>
      <View style={concept.grow}>
        <Text style={concept.title} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[picker.meta, working && concept.working]} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      {working ? <Spinner color="green" label="Po is working" /> : null}
    </View>
  );
}

function ConceptNote({
  index,
  text,
  selected = false,
  editable = false,
  extra,
}: {
  index: number;
  text: string;
  selected?: boolean;
  editable?: boolean;
  extra?: string;
}) {
  return (
    <View style={[concept.note, selected && concept.noteSelected]}>
      <Button size="icon" variant="ghost" accessibilityLabel={`Find mark ${index}`}>
        <View style={concept.badge}>
          <Text style={concept.badgeText}>{index}</Text>
        </View>
      </Button>
      <View style={concept.grow}>
        {editable ? (
          <Textarea rows={2} accessibilityLabel={`Mark ${index} explanation`} value={text} onChangeText={noop} />
        ) : (
          <Text style={picker.label}>{text}</Text>
        )}
        {extra ? <Text style={picker.meta}>{extra}</Text> : null}
      </View>
      <Button size="icon" variant="ghost" accessibilityLabel={`Remove mark ${index}`}>
        <TrashIcon />
      </Button>
    </View>
  );
}

function ConceptFooter({ meta, children }: { meta: string; children: ReactNode }) {
  return (
    <View style={[picker.dock, picker.row, concept.footer]}>
      <Text style={[picker.meta, picker.grow]}>{meta}</Text>
      {children}
    </View>
  );
}

function ConceptImage({ marks = NOTES }: { marks?: AuthorDocumentViewProps['notes'] }) {
  const [area, setArea] = useState({ width: 0, height: 0 });
  const width = Math.min(area.width, area.height * 0.75);
  return (
    <View style={picker.canvas} onLayout={(event) => setArea(event.nativeEvent.layout)}>
      {width > 0 ? (
        <AnnotationSurface
          accessibilityLabel="landing-hero.png"
          marks={marks.map((note, index) => ({ ...note, label: String(index + 1) }))}
        >
          <Image source={{ uri: PAGE }} style={{ width, height: width / 0.75 }} resizeMode="contain" />
        </AnnotationSurface>
      ) : null}
    </View>
  );
}

function ReviewConcept({
  scheme = 'dark',
  state = 'review',
}: {
  scheme?: 'light' | 'dark';
  state?: 'review' | 'failed' | 'sent';
}) {
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={picker.screen}>
        <ConceptHeader title="landing-hero.png" subtitle="Image · 2 marks" />
        <ConceptImage />
        <Sheet open onOpenChange={noop}>
          {/* Inline here only because a static render cannot measure a pinned footer; the build pins it. */}
          <SheetContent>
            <SheetHeader closeLabel="Close review">
              <SheetTitle>Review 2 marks</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>Tap a number to find the mark on the image.</SheetDescription>
              <ConceptNote index={1} text={NOTES[0]!.text} selected editable />
              <ConceptNote index={2} text={NOTES[1]!.text} editable extra="Box mark · Preview crop" />
            </SheetBody>
            <View style={[concept.sheetFooter, concept.footer]}>
              {state === 'failed' ? (
                <Text style={concept.failed} accessibilityRole="alert">
                  Couldn't send: the connection dropped. Your notes are still here.
                </Text>
              ) : state === 'sent' ? (
                <View style={picker.row}>
                  <CheckIcon color="green" />
                  <Text style={[picker.meta, concept.working]}>Sent to the agent. You can keep marking.</Text>
                </View>
              ) : (
                <Text style={picker.meta}>
                  Sends the marked image with your explanations. The original stays unchanged.
                </Text>
              )}
              <View style={picker.row}>
                <Button size="card" variant="ghost" style={picker.grow}>
                  {state === 'sent' ? 'Done' : 'Keep marking'}
                </Button>
                {state === 'sent' ? null : (
                  <Button size="card" variant="primary" style={picker.grow}>
                    {state === 'failed' ? 'Try again' : 'Send 2 notes'}
                  </Button>
                )}
              </View>
            </View>
          </SheetContent>
        </Sheet>
      </View>
    </AuthorStoryFrame>
  );
}

function HeaderConcept({ scheme = 'dark', working = false }: { scheme?: 'light' | 'dark'; working?: boolean }) {
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={picker.screen}>
        <ConceptHeader
          title="landing-hero.png"
          subtitle={working ? 'Po is working on your 2 notes' : 'Image · 2 marks, not sent'}
          working={working}
        />
        <ConceptImage />
        <ConceptFooter meta={working ? 'Sent · you can keep marking' : '2 marks · original unchanged'}>
          <Button size="lg" variant="primary">
            Review & send
          </Button>
        </ConceptFooter>
      </View>
    </AuthorStoryFrame>
  );
}

function TextConcept({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={picker.screen}>
        <ConceptHeader title="launch-notes.md" subtitle="Markdown · 1 note" />
        <View style={concept.body}>
          <SegmentedControl
            accessibilityLabel="View"
            options={[
              { value: 'read', label: 'Read' },
              { value: 'source', label: 'Source' },
            ]}
            value="read"
            onValueChange={noop}
          />
          <Text style={concept.heading}>Launch notes</Text>
          <Text style={picker.label}>
            Po now opens your files on the phone.{' '}
            <Text style={concept.marked}>Mark what should change and send it to the agent.</Text>
          </Text>
          <Text style={picker.label}>{'•  Images and text first\n•  Spreadsheets and slides next'}</Text>
          <Text style={concept.section}>Notes</Text>
          <ConceptNote index={1} text={'Say "files and images", not just files.'} extra="Line 3" />
        </View>
        <ConceptFooter meta="1 note · file unchanged">
          <Button size="lg" variant="primary">
            Send 1 note
          </Button>
        </ConceptFooter>
      </View>
    </AuthorStoryFrame>
  );
}

function VideoConcept() {
  return (
    <AuthorStoryFrame>
      <View style={picker.screen}>
        <ConceptHeader title="launch-demo.mp4" subtitle="Video · paused at 0:12.5" />
        <View style={[picker.row, concept.bar]}>
          <Button size="md" variant="ghost">
            <PlayCircleIcon />
            Back to video
          </Button>
          <Text style={[picker.meta, picker.grow, concept.end]}>Marking frame 0:12.5</Text>
        </View>
        <ConceptImage marks={[{ id: 'f', x: 0.4, y: 0.3, text: '' }]} />
        <View style={concept.body}>
          <ConceptNote index={1} text="Hold this moment a little longer." extra="At 0:12.5" />
        </View>
        <ConceptFooter meta="1 note · video unchanged">
          <Button size="lg" variant="primary">
            Send 1 note
          </Button>
        </ConceptFooter>
      </View>
    </AuthorStoryFrame>
  );
}

function CropConcept() {
  return (
    <AuthorStoryFrame>
      <View style={picker.screen}>
        <ConceptHeader title="landing-hero.png" subtitle="Crop preview from mark 1" />
        <ConceptImage marks={RECTANGLE} />
        <ConceptFooter meta="Check the crop, then save it">
          <Button size="lg" variant="ghost">
            Cancel
          </Button>
          <Button size="lg" variant="primary">
            Save crop
          </Button>
        </ConceptFooter>
      </View>
    </AuthorStoryFrame>
  );
}

export const ConceptReview = { render: () => <ReviewConcept /> };
export const ConceptReviewLight = { render: () => <ReviewConcept scheme="light" /> };
export const ConceptReviewFailed = { render: () => <ReviewConcept state="failed" /> };
export const ConceptReviewSent = { render: () => <ReviewConcept state="sent" /> };
export const ConceptHeaderIdle = { render: () => <HeaderConcept /> };
export const ConceptHeaderWorking = { render: () => <HeaderConcept working /> };
export const ConceptText = { render: () => <TextConcept /> };
export const ConceptTextLight = { render: () => <TextConcept scheme="light" /> };
export const ConceptVideo = { render: () => <VideoConcept /> };
export const ConceptCrop = { render: () => <CropConcept /> };

const concept = StyleSheet.create((theme: PoNativeTheme) => ({
  grow: { flex: 1, minWidth: 0 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minHeight: 52,
    paddingHorizontal: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  back: { color: theme.colors.hi, fontSize: 30, lineHeight: 32, width: 24 },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
  },
  working: { color: theme.colors.green },
  note: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(1),
    padding: theme.spacing(1),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  noteSelected: { borderColor: theme.colors['edge-magenta'] },
  badge: {
    width: 26,
    height: 26,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  badgeText: {
    color: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
  },
  footer: { borderTopWidth: 1, borderTopColor: theme.colors.border },
  sheetFooter: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
  failed: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  body: { flex: 1, padding: theme.spacing(4), gap: theme.spacing(3) },
  heading: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: '700',
  },
  marked: { backgroundColor: theme.colors['tint-magenta'] },
  section: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
  },
  bar: { paddingHorizontal: theme.spacing(2), paddingTop: theme.spacing(2) },
  end: { textAlign: 'right' },
}));
const picker = StyleSheet.create((theme: PoNativeTheme, rt) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  pill: {
    position: 'absolute',
    right: theme.spacing(2),
    top: theme.spacing(2),
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.rail,
  },
  pillDivider: { width: 1, height: theme.spacing(4), backgroundColor: theme.colors.border },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  label: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  grow: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  canvas: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: theme.spacing(2),
    marginTop: theme.spacing(2),
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.lg,
    overflow: 'hidden',
  },
  dock: {
    padding: theme.spacing(2),
    paddingBottom: Math.max(theme.spacing(3), rt.insets.bottom),
    gap: theme.spacing(3),
  },
}));
