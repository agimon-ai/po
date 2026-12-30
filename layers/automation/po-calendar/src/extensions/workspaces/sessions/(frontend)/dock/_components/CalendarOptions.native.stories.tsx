import { Button, HostTag, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';

import { CalendarStoryFrame } from '../../_lib/calendarStoryFrame.native';
import { calendarStyles as s } from '../../_lib/calendarStyles.native';
import {
  CalendarOptions,
  CalendarOptionsContent,
  type CalendarOptionsPage,
  type CalendarOptionsProps,
} from './CalendarOptions.native';

const hosts = [
  { id: 'desk', label: 'MacBook Pro', connected: true },
  { id: 'studio', label: 'Studio Mac', connected: true },
  { id: 'home', label: 'Home server', connected: false },
];
const workspaces = [
  { id: 'desk/po', label: 'po-studio', description: 'MacBook Pro · ~/workspace/po-studio' },
  { id: 'studio/po', label: 'po-studio', description: 'Studio Mac · ~/work/po-studio' },
];
const sessions = [
  { id: 'desk/fix', label: 'Fix workflow', description: 'po-studio · MacBook Pro' },
  { id: 'studio/plan', label: 'Weekly plan', description: 'po-studio · Studio Mac' },
];

function OptionsStory({
  scheme = 'dark',
  page: initialPage,
  single = false,
  longNames = false,
  empty = false,
}: {
  scheme?: 'dark' | 'light';
  page?: CalendarOptionsPage;
  single?: boolean;
  longNames?: boolean;
  empty?: boolean;
}) {
  const [open, setOpen] = useState(initialPage !== undefined);
  const [page, setPage] = useState<CalendarOptionsPage>(initialPage ?? 'menu');
  const [scope, setScope] = useState('Everything');
  const [host, setHost] = useState('');
  const [createHost, setCreateHost] = useState('desk');
  const [choice, setChoice] = useState<string>();
  const options: CalendarOptionsProps = {
    scope,
    timezone: 'Australia/Sydney',
    workspace: 'po-studio',
    session: 'Fix workflow',
    hosts: single
      ? hosts.slice(0, 1)
      : hosts.map((item) => (longNames ? { ...item, label: `${item.label} · dev-workstation` } : item)),
    selectedHost: host,
    createHost,
    selectedChoice: choice,
    workspaces: empty ? [] : workspaces,
    sessions,
    onScope: (next, id) => {
      setScope(next);
      setChoice(id);
    },
    onHost: setHost,
    onCreateHost: setCreateHost,
    onCreate: () => undefined,
  };
  return (
    <CalendarStoryFrame scheme={scheme}>
      <View style={[s.scroll, s.content]}>
        <View style={s.row}>
          <Text style={[s.strong, s.grow]}>October 2026</Text>
          <Button variant="ghost">Today</Button>
          <CalendarOptions {...options} />
        </View>
        <View style={s.days}>
          {['Mon 26', 'Tue 27', 'Wed 28', 'Thu 29', 'Fri 30', 'Sat 31', 'Sun 1'].map((day) => (
            <Button key={day} style={s.day} variant={day === 'Fri 30' ? 'primary' : 'ghost'} size="xs">
              {day.replace(' ', '\n')}
            </Button>
          ))}
        </View>
        <Text style={s.strong}>Fri 30</Text>
        <Text style={s.meta}>Times in Australia/Sydney</Text>
        <View style={s.row}>
          <Text style={s.meta}>09:00</Text>
          <View style={[s.card, s.grow]}>
            <Text style={s.strong}>Review notes</Text>
            {single ? null : <HostTag label="MacBook Pro" />}
          </View>
        </View>
        <View style={s.row}>
          <Text style={s.meta}>11:00</Text>
          <View style={[s.card, s.grow]}>
            <Text style={s.strong}>Weekly plan</Text>
            {single ? null : <HostTag label="Studio Mac" />}
          </View>
        </View>
      </View>
      {initialPage === undefined ? null : (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent scrollable={false}>
            <CalendarOptionsContent {...options} page={page} onPage={setPage} onClose={() => setOpen(false)} />
          </SheetContent>
        </Sheet>
      )}
    </CalendarStoryFrame>
  );
}

const meta = {
  title: 'Native/Calendar/Options',
  component: CalendarOptions,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <OptionsStory /> };
export const CalendarLight = { render: () => <OptionsStory scheme="light" /> };
export const MultiHostDark = { render: () => <OptionsStory page="menu" /> };
export const MultiHostLight = { render: () => <OptionsStory page="menu" scheme="light" /> };
export const SingleHostDark = { render: () => <OptionsStory page="menu" single /> };
export const SingleHostLight = { render: () => <OptionsStory page="menu" single scheme="light" /> };
export const Scope = { render: () => <OptionsStory page="scope" /> };
export const Workspace = { render: () => <OptionsStory page="Workspace" /> };
export const Session = { render: () => <OptionsStory page="Session" /> };
export const Computers = { render: () => <OptionsStory page="hosts" /> };
export const Creation = { render: () => <OptionsStory page="create" /> };
export const LongNames = { render: () => <OptionsStory page="menu" longNames /> };
export const EmptyWorkspaces = { render: () => <OptionsStory page="Workspace" empty /> };
