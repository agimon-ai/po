/*
 * Plain CSF objects, as the web stories. The icon set is native only, so its
 * sections are its own. style-system renders on web, where every icon draws
 * its Material glyph; SF Symbols are checked on an iOS device.
 */
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronLeftIcon,
  ChevronUpIcon,
  CloseIcon,
  FileIcon,
  SearchIcon,
  ImageIcon,
  SlidersIcon,
  FolderIcon,
  GlobeIcon,
  LanguagesIcon,
  BranchIcon,
  ForkIcon,
  HomeIcon,
  ActivityIcon,
  ArrowRightIcon,
  PlusIcon,
  UserIcon,
  UsersIcon,
  IdCardIcon,
  PlayCircleIcon,
  WorkflowIcon,
  PaletteIcon,
  LightbulbIcon,
  SparklesIcon,
  LockIcon,
  ShieldIcon,
  DownloadIcon,
  MicIcon,
  MonitorIcon,
  ServerIcon,
  SmartphoneIcon,
  AudioLinesIcon,
  StopIcon,
  CopyIcon,
  EditIcon,
  GearIcon,
  KebabIcon,
  MenuIcon,
  MessageIcon,
  SendIcon,
  ListIcon,
  TargetIcon,
  TaskIcon,
  TrashIcon,
  WrenchIcon,
  TerminalIcon,
  HandIcon,
  PointerIcon,
  NoteIcon,
  PinIcon,
  BoxIcon,
  UndoIcon,
  RedoIcon,
  ArrowUpRightIcon,
  HighlighterIcon,
  EraserIcon,
  MinusIcon,
  FitIcon,
} from './icons';

const ICONS = [
  ['Check', CheckIcon],
  ['ChevronDown', ChevronDownIcon],
  ['ChevronRight', ChevronRightIcon],
  ['ChevronLeft', ChevronLeftIcon],
  ['ChevronUp', ChevronUpIcon],
  ['Alert', AlertIcon],
  ['Copy', CopyIcon],
  ['Message', MessageIcon],
  ['Kebab', KebabIcon],
  ['Menu', MenuIcon],
  ['Edit', EditIcon],
  ['Gear', GearIcon],
  ['Send', SendIcon],
  ['List', ListIcon],
  ['Target', TargetIcon],
  ['Task', TaskIcon],
  ['Trash', TrashIcon],
  ['Wrench', WrenchIcon],
  ['Close', CloseIcon],
  ['File', FileIcon],
  ['Search', SearchIcon],
  ['Image', ImageIcon],
  ['Sliders', SlidersIcon],
  ['Download', DownloadIcon],
  ['Mic', MicIcon],
  ['Monitor', MonitorIcon],
  ['Server', ServerIcon],
  ['Smartphone', SmartphoneIcon],
  ['AudioLines', AudioLinesIcon],
  ['Stop', StopIcon],
  ['Terminal', TerminalIcon],
  ['Hand', HandIcon],
  ['Pointer', PointerIcon],
  ['Note', NoteIcon],
  ['Pin', PinIcon],
  ['Box', BoxIcon],
  ['Undo', UndoIcon],
  ['Redo', RedoIcon],
  ['ArrowUpRight', ArrowUpRightIcon],
  ['Highlighter', HighlighterIcon],
  ['Eraser', EraserIcon],
  ['Minus', MinusIcon],
  ['Fit', FitIcon],
  ['Folder', FolderIcon],
  ['Globe', GlobeIcon],
  ['Languages', LanguagesIcon],
  ['Branch', BranchIcon],
  ['Fork', ForkIcon],
  ['Home', HomeIcon],
  ['Activity', ActivityIcon],
  ['ArrowRight', ArrowRightIcon],
  ['Plus', PlusIcon],
  ['User', UserIcon],
  ['Users', UsersIcon],
  ['IdCard', IdCardIcon],
  ['PlayCircle', PlayCircleIcon],
  ['Workflow', WorkflowIcon],
  ['Palette', PaletteIcon],
  ['Lightbulb', LightbulbIcon],
  ['Sparkles', SparklesIcon],
  ['Lock', LockIcon],
  ['Shield', ShieldIcon],
] as const;
const SIZES = [12, 16, 20, 24] as const;
const COLOURS = ['hi', 'text', 'dim', 'faint', 'green', 'magenta', 'red'] as const;

const meta = {
  title: 'Native/Components/Icons',
  component: CheckIcon,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        {/* The icons layer cannot import SectionLabel, so the heading restates its style. */}
        <Text style={styles.heading}>All icons</Text>
        <View style={styles.grid}>
          {ICONS.map(([name, Icon]) => (
            <View key={name} style={styles.cell}>
              <Icon size={20} color="text" />
              <Text style={styles.caption}>{name}</Text>
            </View>
          ))}
        </View>
      </View>
      <View style={styles.section}>
        <Text style={styles.heading}>Size</Text>
        <View style={styles.row}>
          {SIZES.map((size) => (
            <GearIcon key={size} size={size} color="text" />
          ))}
        </View>
      </View>
      <View style={styles.section}>
        <Text style={styles.heading}>Colour</Text>
        <View style={styles.row}>
          {COLOURS.map((color) => (
            <TaskIcon key={color} size={20} color={color} />
          ))}
        </View>
      </View>
      <View style={styles.section}>
        <Text style={styles.heading}>Default ink</Text>
        <View style={styles.row}>
          <KebabIcon />
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(3) },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  cell: { width: theme.spacing(19), alignItems: 'center', gap: theme.spacing(1), paddingVertical: theme.spacing(2) },
  heading: {
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  caption: { color: theme.colors.dim, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
}));
