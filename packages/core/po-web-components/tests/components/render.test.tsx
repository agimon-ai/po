import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  Checkbox,
  cn,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  collapseLines,
  Dialog,
  DialogContent,
  DialogTitle,
  type DiffHunk,
  DiffView,
  Dot,
  DropdownMenu,
  DropdownMenuTrigger,
  EmptyState,
  HashlineLines,
  Input,
  Kbd,
  Label,
  LoadingState,
  Markdown,
  MessageItem,
  MessageItemBody,
  MessageItemGroup,
  MessageItemHeader,
  MessageItemHeaderAccessoryContext,
  MessageItemStatus,
  MessageLines,
  NavTab,
  NavTabBadge,
  optionListHint,
  OptionList,
  optionMarker,
  OptionRow,
  Panel,
  PanelBody,
  PanelHeader,
  Popover,
  PopoverTrigger,
  Progress,
  RadioGroup,
  RadioGroupCard,
  RadioGroupItem,
  ReviewCommentDraft,
  ScrollArea,
  SectionLabel,
  Select,
  SelectTrigger,
  SelectValue,
  Separator,
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
  Skeleton,
  Spinner,
  STATUS_EDGE,
  StatusBadge,
  StreamCursor,
  Switch,
  SyntaxLine,
  SyntaxText,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  toolTone,
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
} from '../../src/exports';

const html = (node: React.ReactElement): string => renderToStaticMarkup(node);

describe('cn', () => {
  it('joins conditionally and lets the last Tailwind conflict win', () => {
    const hidden = [] as string[];
    expect(cn('px-2', hidden.length > 0 && 'hidden', 'px-3')).toBe('px-3');
  });
});

describe('primitives', () => {
  it('draws a button from theme tokens only, defaulting to type=button', () => {
    const out = html(
      <Button variant="primary" size="sm">
        go
      </Button>,
    );
    expect(out).toContain('type="button"');
    expect(out).toContain('bg-po-selected');
    expect(out).toContain('text-po-on-selected');
    expect(out).toContain('focus-visible:ring-po-green/70');
    expect(out).not.toMatch(/#[0-9a-f]{6}/i);
    expect(
      html(
        <Button asChild>
          <a href="/x">link</a>
        </Button>,
      ),
    ).toContain('<a');
  });

  it.each([
    ['xs', 'h-6'],
    ['sm', 'h-7'],
    ['md', 'h-8'],
    ['lg', 'h-9'],
    ['icon', 'h-6'],
    ['icon-md', 'h-8'],
  ] as const)('keeps the %s button on the target-size ladder', (size, height) => {
    const out = html(<Button size={size}>go</Button>);
    expect(out).toContain('min-h-6');
    expect(out).toContain('min-w-6');
    expect(out).toContain(height);
  });
  it('badges, dots and status pills carry their tone', () => {
    expect(html(<Badge tone="green">ok</Badge>)).toContain('text-po-green');
    expect(html(<Dot tone="yellow" pulse />)).toContain('animate-pulse');
    expect(html(<StatusBadge tone="running">running</StatusBadge>)).toContain('bg-po-tint-yellow');
    expect(STATUS_EDGE.error).toBe('border-po-edge-red');
  });

  it.each([
    ['xs', 'min-h-6'],
    ['sm', 'min-h-7'],
    ['md', 'min-h-8'],
    ['lg', 'min-h-9'],
  ] as const)('aligns the %s field with its button without sizing bare composers', (size, minimum) => {
    expect(html(<Input size={size} />)).toContain(minimum);
    expect(html(<Textarea size={size} />)).toContain(minimum);
    expect(html(<Input variant="bare" size={size} />)).toContain('min-h-0');
    expect(html(<Textarea variant="bare" size={size} />)).toContain('min-h-0');
    expect(html(<Input size={size} />)).toContain('pointer-coarse:text-xl');
    expect(html(<Textarea size={size} className="text-lg" />)).toContain('pointer-coarse:text-xl');
  });
  it('fields, labels and layout pieces render', () => {
    expect(html(<Input placeholder="p" />)).toContain('placeholder="p"');
    expect(html(<Textarea variant="bare" />)).toContain('bg-transparent');
    expect(html(<Kbd>SPC</Kbd>)).toContain('<kbd');
    expect(html(<SectionLabel>sessions</SectionLabel>)).toContain('font-semibold');
    expect(html(<Separator orientation="vertical" />)).toContain('data-orientation="vertical"');
    expect(html(<Spinner />)).toContain('animate-spin');
    expect(html(<StreamCursor />)).toContain('animate-po-blink');
    expect(
      html(
        <Panel>
          <PanelHeader>h</PanelHeader>
          <PanelBody>b</PanelBody>
        </Panel>,
      ),
    ).toContain('bg-po-deep');
    expect(
      html(
        <EmptyState title="nothing" description="yet">
          <Button>act</Button>
        </EmptyState>,
      ),
    ).toContain('nothing');
  });

  it('renders the loading state as one polite status with skeleton rows, never the empty card', () => {
    const panel = html(<LoadingState label="Loading tasks" />);
    expect(panel).toContain('role="status"');
    expect(panel).toContain('aria-busy="true"');
    expect(panel).toContain('Loading tasks');
    expect(panel.match(/data-slot="skeleton"/gu)).toHaveLength(9);
    expect(panel).not.toContain('empty-state');
    const inline = html(<LoadingState size="inline" label="Loading events" />);
    expect(inline.match(/data-slot="skeleton"/gu)).toHaveLength(1);
    expect(html(<LoadingState as="li" size="compact" rows={2} label="x" />)).toMatch(/^<li/u);
  });

  it('renders the empty state card: heading, actions, error alert and list row', () => {
    const noop = () => {};
    const card = html(
      <EmptyState
        size="page"
        title="No session yet"
        description="Start one."
        action={{ label: 'New session', onAction: noop, testId: 'go' }}
        secondaryAction={{ label: 'Add workspace', onAction: noop }}
      />,
    );
    expect(card).toContain('role="heading" aria-level="2"');
    expect(card).toContain('data-testid="go"');
    expect(card).toContain('Add workspace');
    expect(card).toContain('border-dashed');
    expect(card).not.toContain('role="alert"');

    const error = html(<EmptyState tone="error" title="Could not load" />);
    expect(error).toContain('role="alert"');
    expect(error).toContain('text-po-red');
    expect(error).toContain('<svg');

    const row = html(<EmptyState as="li" size="compact" surface="plain" title="No results" />);
    expect(row.startsWith('<li')).toBe(true);
    expect(row).not.toContain('bg-po-panel');

    const inline = html(
      <EmptyState
        size="inline"
        icon={<span>glyph</span>}
        title="No tasks yet"
        description="Po adds tasks here as it works."
        action={{ label: 'Add', onAction: noop }}
      />,
    );
    expect(inline).toContain('No tasks yet');
    expect(inline).toContain('Po adds tasks here as it works.');
    expect(inline).toContain('Add');
    expect(inline).not.toContain('glyph');
    expect(inline).not.toContain('role="heading"');
    expect(inline).not.toContain('bg-po-panel');

    const inlineError = html(
      <EmptyState
        size="inline"
        tone="error"
        title="Couldn't refresh"
        action={{ label: 'Try again', onAction: () => undefined }}
      />,
    );
    expect(inlineError).toContain('role="alert"');
    expect(inlineError).toContain('justify-between');
    expect(inlineError).not.toContain('text-po-red');
    expect(inlineError).toMatch(/<button[^>]*text-po-green[^>]*>.*Try again.*<svg/u);
  });

  it('renders GitHub-flavored Markdown through the shared safe presentation', () => {
    const out = html(
      <Markdown
        text={[
          '# One',
          '## Two',
          '### Three',
          '#### Four',
          '',
          'Paragraph **bold** *italic* ~~gone~~ [link](https://example.com) `inline`.',
          '',
          '> quote',
          '',
          '- item',
          '',
          '1. first',
          '',
          '---',
          '',
          '| A | B |',
          '| - | - |',
          '| 1 | 2 |',
          '',
          '![alt](https://example.com/a.png)',
          '',
          '```ts',
          'const value = 1;',
          '```',
        ].join('\n')}
      />,
    );
    expect(out).toContain('<h1');
    expect(out).toContain('<h4');
    expect(out).toContain('<table');
    expect(out).toContain('<blockquote');
    expect(out).toContain('<del');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('<img');
    expect(out).toContain('const value = 1;');
  });
  it('message items carry their tone, offer the toggle only when expandable, and share expanded with their parts', () => {
    const collapsed = html(
      <MessageItem tone="error" expandable data-testid="x">
        {({ expanded }) => (
          <>
            <MessageItemHeader title="bash">{expanded ? 'open' : 'closed'}</MessageItemHeader>
            <MessageItemBody>b</MessageItemBody>
          </>
        )}
      </MessageItem>,
    );
    expect(collapsed).toContain('border-po-edge-red');
    expect(collapsed).toContain('data-testid="x"');
    expect(collapsed).toContain('data-testid="tool-status"');
    expect(collapsed).toContain('Failed');
    expect(collapsed).toContain('data-testid="tool-expand"');
    expect(collapsed).toContain('closed');
    expect(collapsed).toContain('data-slot="message-item-body"');
    expect(collapsed).toContain('Tool call');
    expect(collapsed).not.toMatch(/#[0-9a-f]{6}/i);

    const open = html(
      <MessageItem tone="ok" expandable defaultExpanded>
        {({ expanded }) => <MessageItemHeader title="read">{expanded ? 'open' : 'closed'}</MessageItemHeader>}
      </MessageItem>,
    );
    expect(open).toContain('open');
    expect(open).toContain('data-expanded="true"');

    const plain = html(
      <MessageItem tone="neutral">
        <MessageItemHeader title="x" badge={null}>
          summary
        </MessageItemHeader>
      </MessageItem>,
    );
    expect(plain).not.toContain('tool-expand');
    expect(plain).not.toContain('tool-status');
    expect(plain).toContain('summary');

    expect(html(<MessageItemStatus tone="running">running</MessageItemStatus>)).toContain('◐');
    expect(html(<MessageItemStatus tone="running">running</MessageItemStatus>)).toContain('text-po-yellow');
    expect(html(<MessageItemStatus expands>3 more line(s)</MessageItemStatus>)).toContain('data-testid="tool-more"');
    expect(html(<MessageItemStatus expands>3 more line(s)</MessageItemStatus>)).toContain('min-h-6');
    expect(
      html(
        <MessageItemStatus glyph="●" tone="info">
          bg
        </MessageItemStatus>,
      ),
    ).toContain('text-po-blue');
  });

  it('an item inside another item drops its frame and the tool-call lead but keeps its title', () => {
    const out = html(
      <MessageItem tone="ok">
        <MessageItemHeader title="exec" />
        <MessageItem tone="error" data-testid="inner">
          <MessageItemHeader title="task">upsert</MessageItemHeader>
          <MessageItemBody>b</MessageItemBody>
        </MessageItem>
      </MessageItem>,
    );
    const inner = out.slice(out.indexOf('data-testid="inner"') - 200);
    expect(inner).toContain('data-nested="true"');
    expect(inner).not.toContain('border-po-edge-red');
    expect(inner).not.toContain('Tool call');
    expect(inner).toContain('task');
    expect(inner).toContain('border-t-0');
    expect(out.match(/Tool call/g)).toHaveLength(1);
  });
  it('captures a scoped header accessory before status without leaking into nested or sibling items', () => {
    const accessory = <StatusBadge data-testid="accessory">HOOK</StatusBadge>;
    const out = html(
      <>
        <MessageItemHeaderAccessoryContext value={accessory}>
          <MessageItem tone="ok">
            {({ headerAccessory }) => {
              expect(headerAccessory).toBe(accessory);
              return (
                <>
                  <MessageItemHeader title="outer" />
                  <MessageItem tone="error">
                    {({ headerAccessory: nested }) => {
                      expect(nested).toBeNull();
                      return <MessageItemHeader title="nested" />;
                    }}
                  </MessageItem>
                </>
              );
            }}
          </MessageItem>
        </MessageItemHeaderAccessoryContext>
        <MessageItem tone="ok">
          <MessageItemHeader title="sibling" />
        </MessageItem>
      </>,
    );
    expect(out.match(/data-testid="accessory"/g)).toHaveLength(1);
    expect(out.indexOf('data-testid="accessory"')).toBeLessThan(out.indexOf('data-testid="tool-status"'));
  });

  it('message lines and collapse follow the view logic', () => {
    const out = html(<MessageLines lines={[{ text: 'a', tone: 'success', bold: true, indent: true }]} />);
    expect(out).toContain('text-po-green');
    expect(out).toContain('font-bold');
    expect(out).toContain('pl-4');
    expect(collapseLines(['a', 'b', 'c'], 2, false)).toEqual({
      shown: ['a', 'b'],
      hidden: 1,
    });
    expect(collapseLines(['a', 'b', 'c'], 2, true)).toEqual({
      shown: ['a', 'b', 'c'],
      hidden: 0,
    });
    expect(collapseLines(['a'], 2, false)).toEqual({ shown: ['a'], hidden: 0 });
    expect(toolTone({ running: true, isError: true })).toBe('running');
    expect(toolTone({ running: false, isError: true })).toBe('error');
    expect(toolTone({ running: false, isError: false })).toBe('ok');
  });

  it('draws hashline results with a file heading, a gutter, and a non-colour match cue', () => {
    const out = html(
      <HashlineLines
        gutter={2}
        lines={[
          { type: 'file', path: 'src/a.ts' },
          {
            type: 'tagged',
            value: { line: 12, content: 'hit', marker: 'match' },
          },
          {
            type: 'tagged',
            value: { line: 13, content: 'near', marker: 'context' },
          },
          { type: 'plain', text: 'native row' },
        ]}
      />,
    );
    expect(out).toContain('src/a.ts');
    // The wire format's `>>` is for agents; people get a bar, weight and a label.
    expect(out).not.toContain('&gt;&gt;');
    expect(out).toContain('data-match="true"');
    expect(out).toContain('border-po-blue');
    expect(out).toContain('font-semibold text-po-hi');
    expect(out).toContain('<span class="sr-only">match </span>');
    expect(out).toContain('width:2ch');
    expect(out).toContain('native row');
  });

  it('draws a matches-only grep body plain', () => {
    const out = html(
      <HashlineLines
        gutter={1}
        lines={[
          { type: 'tagged', value: { line: 1, content: 'a', marker: 'match' } },
          { type: 'tagged', value: { line: 2, content: 'b', marker: 'match' } },
        ]}
      />,
    );
    expect(out).not.toContain('&gt;&gt;');
    expect(out).not.toContain('data-match');
    expect(out).not.toContain('border-l-2');
    expect(out).not.toContain('sr-only');
  });

  it('shows code plain before a grammar has answered, and coloured once it has', () => {
    // The first paint is the text itself: highlighting is asynchronous, so a
    // card is readable whether or not a parser ever arrives.
    const plain = html(<SyntaxText text={'const x = 1;\nexport { x };'} path="src/a.ts" />);
    expect(plain).toContain('const x = 1;');
    expect(plain).toContain('export { x };');
    expect(plain).toContain('data-highlighted="false"');

    const coloured = html(
      <SyntaxLine
        spans={[{ text: 'const', token: 'keyword' }, { text: ' x = ' }, { text: '1', token: 'literal' }]}
        text=""
      />,
    );
    expect(coloured).toContain('var(--po-magenta)');
    expect(coloured).toContain('var(--po-orange)');
    expect(coloured).toContain('const');

    // Without spans the line is its own plain text, which is what every card
    // renders until its file has parsed.
    expect(html(<SyntaxLine text="const x = 1;" />)).toContain('const x = 1;');
  });

  it('keeps tool groups header-only by default', () => {
    const out = html(
      <MessageItemGroup tone="ok" title="ls" summary="2 calls">
        <MessageItem>
          <MessageItemHeader title="ls">hidden listing</MessageItemHeader>
        </MessageItem>
      </MessageItemGroup>,
    );
    expect(out).toContain('2 calls');
    expect(out).toContain('Completed');
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain('hidden listing');
  });

  it('turns items into rows inside an expanded group, which says the shared part once', () => {
    const out = html(
      <MessageItemGroup tone="error" title="bash" summary="· 2 calls" defaultExpanded>
        <MessageItem tone="ok">
          <MessageItemHeader title="bash">pnpm lint</MessageItemHeader>
        </MessageItem>
        <MessageItem tone="error">
          <MessageItemHeader title="bash">pnpm test</MessageItemHeader>
        </MessageItem>
      </MessageItemGroup>,
    );
    // The group states the tool and the run's outcome.
    expect(out).toContain('2 calls');
    expect(out).toContain('Failed');
    // A row keeps its tone as an edge, not as a card of its own.
    expect(out).toContain('border-l-2');
    expect(out).toContain('data-grouped="true"');
    // The tool's name is stated once, by the group, and not again per row.
    expect(out.match(/>bash<\/span>/g)).toHaveLength(1);
    expect(out.match(/Failed/g)).toHaveLength(2);
    expect(out).not.toContain('Completed');

    // On its own the same item is a card, with its title and its badge back.
    const alone = html(
      <MessageItem tone="ok">
        <MessageItemHeader title="bash">pnpm lint</MessageItemHeader>
      </MessageItem>,
    );
    expect(alone).toContain('>bash</span>');
    expect(alone).toContain('Completed');
  });

  it('shrinks a nested item outcome to its glyph, keeping the word for screen readers', () => {
    const out = html(
      <MessageItem tone="ok">
        <MessageItemHeader title="exec">script</MessageItemHeader>
        <MessageItem tone="ok">
          <MessageItemHeader title="design.componentVisual">story</MessageItemHeader>
        </MessageItem>
      </MessageItem>,
    );
    expect(out.match(/data-testid="tool-status"/g)).toHaveLength(2);
    expect(out.match(/<span class="sr-only">Completed<\/span>/g)).toHaveLength(1);
  });
  it('lends its styling to another element wherever asChild is offered', () => {
    expect(
      html(
        <Badge asChild tone="violet">
          <a href="/x">chip</a>
        </Badge>,
      ),
    ).toContain('<a');
    expect(
      html(
        <StatusBadge asChild tone="ok">
          <a href="/x">pill</a>
        </StatusBadge>,
      ),
    ).toContain('<a');
    expect(
      html(
        <NavTab asChild active>
          <a href="/x">tab</a>
        </NavTab>,
      ),
    ).toContain('data-active="true"');
  });

  it('shows a spinner and refuses clicks while a button is loading', () => {
    const busy = html(
      <Button loading loadingLabel="saving">
        save
      </Button>,
    );
    expect(busy).toContain('animate-spin');
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain('disabled');
    expect(busy).toContain('saving');
    // A labelled spinner is a live status; an unlabelled one stays decorative.
    expect(html(<Spinner />)).toContain('aria-hidden');
    // <output> carries an implicit status role, so no explicit role attribute is needed.
    expect(html(<Spinner label="loading" />)).toContain('<output');
  });

  it('offers the form controls a settings page needs', () => {
    expect(html(<Checkbox defaultChecked />)).toContain('data-state="checked"');
    expect(html(<Switch defaultChecked />)).toContain('data-state="checked"');
    expect(
      html(
        <RadioGroup defaultValue="a">
          <RadioGroupItem value="a" />
          <RadioGroupCard value="b">card</RadioGroupCard>
        </RadioGroup>,
      ),
    ).toContain('role="radiogroup"');
    expect(html(<Label htmlFor="x">name</Label>)).toContain('for="x"');
    expect(
      html(
        <Select>
          <SelectTrigger>
            <SelectValue placeholder="pick" />
          </SelectTrigger>
        </Select>,
      ),
    ).toContain('pick');
    expect(html(<Progress value={40} />)).toContain('role="progressbar"');
    expect(html(<Skeleton className="h-4" />)).toContain('animate-pulse');
    expect(
      html(
        <Avatar>
          <AvatarFallback>vn</AvatarFallback>
        </Avatar>,
      ),
    ).toContain('vn');
  });

  it('uses jade for control selection and focus while keeping information blue', () => {
    const controls = [
      html(<Checkbox defaultChecked />),
      html(<Switch defaultChecked />),
      html(<Input />),
      html(<Textarea />),
      html(
        <RadioGroup defaultValue="a">
          <RadioGroupItem value="a" />
          <RadioGroupCard value="b">card</RadioGroupCard>
        </RadioGroup>,
      ),
      html(
        <Select>
          <SelectTrigger>
            <SelectValue placeholder="pick" />
          </SelectTrigger>
        </Select>,
      ),
      html(
        <Tabs defaultValue="a">
          <TabsList>
            <TabsTrigger value="a">one</TabsTrigger>
          </TabsList>
        </Tabs>,
      ),
      html(
        <NavTab active href="/">
          one
        </NavTab>,
      ),
      html(<OptionRow active>one</OptionRow>),
    ];
    for (const out of controls) {
      expect(out).toMatch(/po-(?:tint-|edge-)?green/);
      expect(out).not.toMatch(/po-(?:tint-|edge-)?blue/);
    }
    expect(html(<StatusBadge tone="info">info</StatusBadge>)).toContain('text-po-blue');
  });
  it("draws an option list whose rows are options and whose cursor is the surface's", () => {
    const out = html(
      <OptionList
        options={['first', 'second']}
        cursor={1}
        onCursorChange={() => undefined}
        onSelect={() => undefined}
        testIdPrefix="option"
      />,
    );
    expect(out).toContain('role="listbox"');
    expect(out).toContain('data-testid="options"');
    expect(out).toContain('data-testid="option-1"');
    expect(out).toContain('aria-selected="true"');
    expect(out).toContain('bg-po-tint-green');
    expect(html(<OptionRow density="compact">row</OptionRow>)).toContain('role="option"');
    expect(optionMarker(0)).toBe('1');
    expect(optionMarker(9)).toBe('·');
    expect(optionListHint(3)).toContain('1-9 select');
    expect(optionListHint(30)).toContain('jump');
  });

  it('stacks tabs, sections and scroll surfaces', () => {
    expect(
      html(
        <Tabs defaultValue="a">
          <TabsList>
            <TabsTrigger value="a">one</TabsTrigger>
          </TabsList>
        </Tabs>,
      ),
    ).toContain('role="tab"');
    expect(html(<NavTabBadge active>3</NavTabBadge>)).toContain('bg-po-green');
    expect(
      html(
        <Accordion type="single" collapsible defaultValue="a">
          <AccordionItem value="a">
            <AccordionTrigger>head</AccordionTrigger>
            <AccordionContent>body</AccordionContent>
          </AccordionItem>
        </Accordion>,
      ),
    ).toContain('head');
    expect(html(<ScrollArea className="h-10">scrolled</ScrollArea>)).toContain('scrolled');
    expect(
      html(
        <Collapsible defaultOpen>
          <CollapsibleTrigger>toggle</CollapsibleTrigger>
          <CollapsibleContent>folded</CollapsibleContent>
        </Collapsible>,
      ),
    ).toContain('folded');
  });

  it('overlays render their triggers while closed', () => {
    expect(
      html(
        <Dialog>
          <DialogContent>
            <DialogTitle>t</DialogTitle>
          </DialogContent>
        </Dialog>,
      ),
    ).toBe('');
    expect(
      html(
        <Sheet>
          <SheetTrigger>detail</SheetTrigger>
          <SheetContent>
            <SheetTitle>t</SheetTitle>
          </SheetContent>
        </Sheet>,
      ),
    ).toContain('detail');
    expect(
      html(
        <Popover>
          <PopoverTrigger>open</PopoverTrigger>
        </Popover>,
      ),
    ).toContain('open');
    expect(
      html(
        <DropdownMenu>
          <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        </DropdownMenu>,
      ),
    ).toContain('menu');
    expect(
      html(
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger>tip</TooltipTrigger>
          </Tooltip>
        </TooltipProvider>,
      ),
    ).toContain('tip');
  });
});

describe('review', () => {
  const hunks: DiffHunk[] = [
    {
      start: 1,
      rows: [
        { marker: ' ', line: 1, content: 'unchanged' },
        { marker: '-', line: 2, content: 'gone' },
        { marker: '+', line: 2, content: 'added' },
      ],
    },
    { start: 40, rows: [{ marker: '+', line: 40, content: 'later' }] },
  ];
  const noop = (): void => undefined;

  it('draws every diff row with its number and marker, and the gap between hunks', () => {
    const out = html(<DiffView hunks={hunks} testId="d" className="extra" />);
    expect(out).toContain('data-testid="d"');
    expect(out).toContain('extra');
    expect(out).toContain('unchanged');
    expect(out).toContain('gone');
    expect(out).toContain('data-diff-line="40"');
    expect(out).toContain('data-diff-marker="-"');
    expect(out).toContain('⋯');
    // Without a selection handler the gutter is plain text, not a control.
    expect(out).not.toContain('data-diff-gutter');
  });

  it('makes each line number a button once a selection handler is set, naming removed lines', () => {
    const out = html(<DiffView hunks={hunks} testId="d" onSelect={noop} />);
    expect(out).toContain('data-diff-gutter="40"');
    expect(out).toContain('aria-label="comment on removed line 2"');
    expect(out).toContain('aria-label="comment on line 1"');
  });

  it('draws content after a row when asked', () => {
    const out = html(
      <DiffView hunks={hunks} testId="d" renderAfterRow={(row) => (row.line === 40 ? <i>note-40</i> : null)} />,
    );
    expect(out).toContain('<i>note-40</i>');
  });

  it('says so when a change moved no lines', () => {
    expect(html(<DiffView hunks={[]} testId="d" />)).toContain('no lines changed');
  });

  it('shows the quoted selection and the range it covers', () => {
    const out = html(
      <ReviewCommentDraft snippet="const retries = 3;" startLine={12} endLine={14} onSubmit={noop} onCancel={noop} />,
    );
    expect(out).toContain('lines 12 to 14');
    expect(out).toContain('const retries = 3;');
    expect(out).toContain('data-testid="review-comment-draft"');
    expect(out).toContain('data-testid="review-comment-body"');
  });

  it('names a removed line and takes a caller test id prefix', () => {
    const out = html(
      <ReviewCommentDraft
        snippet="gone"
        side="old"
        startLine={2}
        onSubmit={noop}
        onCancel={noop}
        testIdPrefix="files-comment"
      />,
    );
    expect(out).toContain('removed line 2');
    for (const id of ['draft', 'body', 'add', 'cancel']) expect(out).toContain(`data-testid="files-comment-${id}"`);
  });

  it('admits when a selection has no line anchor at all', () => {
    expect(html(<ReviewCommentDraft snippet="rendered" onSubmit={noop} onCancel={noop} />)).toContain('no line anchor');
  });
});
