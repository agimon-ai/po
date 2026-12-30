import { IconColorContext } from '@agimon-ai/po-native-components/shell';
import type { NativeColorToken } from '@agimon-ai/po-theme';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { SymbolView } from 'expo-symbols';
import { useContext } from 'react';
import { Platform, type StyleProp, type ViewStyle } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import { ICON_GLYPHS, type IconName } from './iconGlyphs';

const DEFAULT_SIZE = 16;
const DEFAULT_COLOR: NativeColorToken = 'dim';

export interface IconProps {
  /** Edge length in points. */
  size?: number;
  /** A theme token; defaults to the enclosing Button's label colour, else `dim`. */
  color?: NativeColorToken;
  /** Given one, the icon is announced as an image; without one it is hidden from screen readers. */
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

function createIcon(name: IconName) {
  const glyph = ICON_GLYPHS[name];
  function Icon({ size = DEFAULT_SIZE, color, accessibilityLabel, style }: IconProps) {
    const { theme } = useUnistyles();
    const inherited = useContext(IconColorContext);
    const tint = theme.colors[color ?? inherited ?? DEFAULT_COLOR];
    const a11y =
      accessibilityLabel === undefined
        ? ({
            accessible: false,
            importantForAccessibility: 'no-hide-descendants',
            accessibilityElementsHidden: true,
          } as const)
        : ({ accessible: true, accessibilityRole: 'image', accessibilityLabel } as const);
    if (Platform.OS === 'ios') {
      return (
        <SymbolView
          name={glyph.sf}
          size={size}
          tintColor={tint}
          style={[{ width: size, height: size }, style]}
          {...a11y}
        />
      );
    }
    return <MaterialIcons name={glyph.material} size={size} color={tint} style={style} {...a11y} />;
  }
  Icon.displayName = `${name}Icon`;
  return Icon;
}

export const CheckIcon = createIcon('Check');
export const ChevronDownIcon = createIcon('ChevronDown');
export const ChevronRightIcon = createIcon('ChevronRight');
export const ChevronLeftIcon = createIcon('ChevronLeft');
export const ChevronUpIcon = createIcon('ChevronUp');
export const AlertIcon = createIcon('Alert');
export const CopyIcon = createIcon('Copy');
export const MessageIcon = createIcon('Message');
export const HelpIcon = createIcon('Help');
export const KebabIcon = createIcon('Kebab');
export const MenuIcon = createIcon('Menu');
export const EditIcon = createIcon('Edit');
export const GearIcon = createIcon('Gear');
export const SendIcon = createIcon('Send');
export const ListIcon = createIcon('List');
export const TargetIcon = createIcon('Target');
export const TaskIcon = createIcon('Task');
export const TrashIcon = createIcon('Trash');
export const WrenchIcon = createIcon('Wrench');
export const CloseIcon = createIcon('Close');
export const FolderIcon = createIcon('Folder');
export const GlobeIcon = createIcon('Globe');
export const LanguagesIcon = createIcon('Languages');
export const BranchIcon = createIcon('Branch');
export const ForkIcon = createIcon('Fork');
export const HomeIcon = createIcon('Home');
export const ActivityIcon = createIcon('Activity');
export const ArrowRightIcon = createIcon('ArrowRight');
export const PlusIcon = createIcon('Plus');
export const UserIcon = createIcon('User');
export const UsersIcon = createIcon('Users');
export const IdCardIcon = createIcon('IdCard');
export const PlayCircleIcon = createIcon('PlayCircle');
export const WorkflowIcon = createIcon('Workflow');
export const PaletteIcon = createIcon('Palette');
export const LightbulbIcon = createIcon('Lightbulb');
export const SparklesIcon = createIcon('Sparkles');
export const LockIcon = createIcon('Lock');
export const ShieldIcon = createIcon('Shield');

export const FileIcon = createIcon('File');
export const SearchIcon = createIcon('Search');
export const ImageIcon = createIcon('Image');
export const SlidersIcon = createIcon('Sliders');
export const DownloadIcon = createIcon('Download');
export const MicIcon = createIcon('Mic');
export const MonitorIcon = createIcon('Monitor');
export const ServerIcon = createIcon('Server');
export const SmartphoneIcon = createIcon('Smartphone');
export const AudioLinesIcon = createIcon('AudioLines');
export const StopIcon = createIcon('Stop');
export const TerminalIcon = createIcon('Terminal');
export const HandIcon = createIcon('Hand');
export const PointerIcon = createIcon('Pointer');
export const NoteIcon = createIcon('Note');
export const PinIcon = createIcon('Pin');
export const BoxIcon = createIcon('Box');
export const UndoIcon = createIcon('Undo');
export const RedoIcon = createIcon('Redo');
export const ArrowUpRightIcon = createIcon('ArrowUpRight');
export const HighlighterIcon = createIcon('Highlighter');
export const EraserIcon = createIcon('Eraser');
export const MinusIcon = createIcon('Minus');
export const FitIcon = createIcon('Fit');
export const RefreshIcon = createIcon('Refresh');
export const CalendarIcon = createIcon('Calendar');
export const PlayIcon = createIcon('Play');
export const PauseIcon = createIcon('Pause');
export const Back10Icon = createIcon('Back10');
export const Forward10Icon = createIcon('Forward10');
export const StepBackIcon = createIcon('StepBack');
export const StepForwardIcon = createIcon('StepForward');
