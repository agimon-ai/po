---
name: help-how-to-customise-template
description: Change how the template Po already uses looks, from the person's own package and without Po's source code. Add a backdrop, ambient sound, a composer or empty-state wrapper, a theme, or CSS; covers package setup, install, and checks.
---

# Customise the template in use

Use this when the person likes the layout they have (Elegant, Advanced, Desktop or another) and wants it to look or feel different. One package works in every template, because Po owns these customisation points. If they want a different arrangement of the screen (where the rail, conversation and activity sit), use [Create a template](../help-how-to-create-template/SKILL.md) instead.

Everything here works from an installed Po. You do not need Po's source.

## What can change

| Want                                     | File                                                                                  | Web | Phone                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------- | --- | --------------------- |
| A picture or animation behind everything | `src/extensions/(frontend)/fill/<Name>.backdrop.web.tsx` (and `.native.tsx`)          | yes | yes                   |
| Ambient sound                            | `src/extensions/(frontend)/fill/<Name>.ambient.web.tsx`                               | yes | no                    |
| Wrap or replace the composer             | `src/extensions/(frontend)/fill/<Name>.composer-region.web.tsx` (and `.native.tsx`)   | yes | yes                   |
| Replace the empty conversation           | `src/extensions/(frontend)/fill/<Name>.empty-state-region.web.tsx`                    | yes | no                    |
| Wrap or replace first-run setup          | `src/extensions/(frontend)/fill/<Name>.onboarding-region.web.tsx` (and `.native.tsx`) | yes | yes                   |
| Wrap or replace the account entry        | `src/extensions/(frontend)/fill/<Name>.account-region.web.tsx` (and `.native.tsx`)    | yes | yes                   |
| A colour theme in Appearance             | `src/extensions/(frontend)/theme/<name>.web.ts` (and `.native.ts`)                    | yes | yes, hex colours only |
| Your own CSS                             | a `.css` file that a web fill imports                                                 | yes | no                    |

Not possible this way: moving the rail, changing which panels exist, or replacing a template's own components. Those need a new template.

## 1. Make a package Po can load

Create a folder anywhere, for example `~/po-packages/my-look`:

```text
my-look/
  package.json
  tsdown.config.ts
  tsconfig.json
  src/extensions/(frontend)/fill/...
  src/extensions/(frontend)/theme/...
```

`package.json`. Pin every `@agimon-ai/*` package to the version `po --version` prints:

```json
{
  "name": "my-look",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "files": ["dist"],
  "exports": { "./package.json": "./package.json" },
  "scripts": { "build": "tsdown" },
  "dependencies": { "@agimon-ai/po-core": "<po --version>" },
  "devDependencies": {
    "@agimon-ai/po-build": "<po --version>",
    "@types/react": "^19",
    "react": "^19",
    "tsdown": "0.23.1",
    "typescript": "7.0.2"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

Keep the `exports` field: the build adds `./extensions/web` (and `./extensions/native`) to it and writes `poWeb` / `poNative` blocks into `package.json`. Never edit those blocks by hand.

`tsdown.config.ts`:

```ts
import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(poExtension());
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "allowImportingTsExtensions": true
  },
  "include": ["src"],
  "exclude": ["node_modules", "dist", "src/**/*.native.*"]
}
```

The folder tree is the contract. `src/extensions/(frontend)/` is host (every workspace and session), `src/extensions/workspaces/(frontend)/` is per workspace, `src/extensions/workspaces/sessions/(frontend)/` is per session. Backdrops, ambient fills and themes are read only from the global folder, so switching sessions never restarts them. Files and folders starting with `_` (such as `_lib/`) are private helpers, not contributions.

The plugin id is the package name without its npm scope and a leading `po-` (`@me/po-my-look` becomes `my-look`). Themes publish as `<pluginId>-<name>`.

## 2. Write the customisation

**A region fill** gets the default as `children`. Rendering `children` decorates the default; leaving it out replaces it. If a fill throws, Po shows what it wrapped, so a broken fill never removes the composer. Several fills on one region nest in plugin order. The fill id is the file name before the slot, in kebab case (`ComposerFrame` becomes `composer-frame`).

```tsx
// src/extensions/(frontend)/fill/ComposerFrame.composer-region.web.tsx
import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

function ComposerFrame({ children }: WebPluginSlotProps) {
  return <div className="rounded-2xl ring-1 ring-po-cyan/40">{children}</div>;
}

export default defineFill({ component: ComposerFrame });
```

```tsx
// src/extensions/(frontend)/fill/Welcome.empty-state-region.web.tsx  (no children: replaces the default)
import { defineFill } from '@agimon-ai/po-core/web';

function Welcome() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6">
      <p className="text-3xl font-semibold text-po-hi">What shall we build next?</p>
    </div>
  );
}

export default defineFill({ component: Welcome });
```

**A backdrop** draws behind the whole app. Po shows exactly one: Po's bamboo by default, or whichever the person picks in Settings, Appearance, Background. The pick is saved as `web.backdrop: <pluginId>/<fillId>` (or `none`) in `~/.po/config.yaml`. Installing a package does not switch to its backdrop, so after adding one, tell the person to pick it there or set `web.backdrop` for them when they ask. Give the fill `data: { label, description }` so Settings names it. While it shows, Po sets `data-po-backdrop` on `<html>` and makes the rail, content, activity and settings regions translucent (70% of the theme background, 12px blur). A detailed picture can lighten that with `--po-backdrop-wash` (for example `60%`) and `--po-backdrop-blur` (for example `1px`) on `:root`. Fill the box with `absolute inset-0 size-full`, read colours from the `--po-<token>` CSS variables so it follows the theme, and honour `prefers-reduced-motion`.

**Ambient** fills are mounted hidden, for audio. Web only, host only.

**A theme**:

```ts
// src/extensions/(frontend)/theme/_lib/midnight.ts
import type { ThemeFile } from '@agimon-ai/po-core/web';

export const midnight: ThemeFile = {
  label: 'Midnight (dark)',
  scheme: 'dark',
  tokens: {
    bg: '#070a18',
    rail: '#050713',
    panel: '#0d1226',
    deep: '#03040b',
    border: '#232b4d',
    'border-soft': '#161c36',
    hi: '#eef2ff',
    text: '#cdd5f3',
    dim: '#8f9bc4',
    faint: '#8590ba',
    blue: '#7aa2ff',
    green: '#5eead4',
    yellow: '#fcd34d',
    red: '#f87171',
    magenta: '#f472b6',
    violet: '#a78bfa',
    cyan: '#22d3ee',
    orange: '#fb923c',
    teal: '#2dd4bf',
    selected: '#2a2f6b',
  },
};
```

```ts
// src/extensions/(frontend)/theme/midnight.web.ts   (copy as midnight.native.ts importing from '@agimon-ai/po-core/native')
import { defineTheme } from '@agimon-ai/po-core/web';

import { midnight } from './_lib/midnight';

export default defineTheme(midnight);
```

All twenty tokens are required. Po validates the theme and turns a bad one into a plugin diagnostic. The phone shows a theme only when every colour is hex; Appearance marks the others "web only". Keep red for real failures.

**CSS**: import a stylesheet from a web fill (`import './my-look.css';`) and list it in `files` if you publish the package. Target the stable region hooks, never a template's class names, which change between versions:

`[data-po-region="rail" | "header" | "content" | "composer" | "controls" | "activity" | "settings"]`

The page pins the cascade order `theme, base, components, utilities, po-user`. An unlayered rule beats every layered rule, the template's utilities included. A rule inside `@layer po-user { ... }` beats Tailwind utilities but yields to unlayered rules. Use theme colours through `var(--po-cyan)` and friends.

**Tailwind classes** work in web fills. Po's palette is available as `po-<token>` (`bg-po-panel`, `text-po-dim`, `ring-po-cyan/40`).

**Phone (`.native.tsx`) files** may import only the modules the app provides: `react`, `react-native`, `react-native-unistyles`, `@tanstack/store`, `@agimon-ai/po-core/native`, `@agimon-ai/po-native-components`, `@agimon-ai/po-native-dashboard`, `@gorhom/bottom-sheet`, `expo-symbols`, `expo-haptics`, `expo-clipboard`, `@expo/vector-icons/MaterialIcons`, `@shopify/flash-list`, `@react-native-segmented-control/segmented-control` and `react-native-safe-area-context`. Any other import fails the phone build. Style with `StyleSheet.create((theme) => ...)` from `react-native-unistyles`, where `theme.colors.<token>` holds the palette.

## 3. Install it

1. In the package folder, install its dependencies with the package manager it uses (`npm install`, `pnpm install`). `po sync` builds the package but never installs its dependencies.
2. Run `npm run build` once and fix any error before involving Po.
3. Add the folder to `default.packages` in `~/.po/presets.yaml` (every repository) or `<repo>/.po/presets.yaml` (one repository). A path starting with `./`, `../` or `/` is a local package; relative paths resolve from the folder holding that `presets.yaml`. An absolute path avoids surprises:

   ```yaml
   default:
     packages:
       - '/path/to/po-packages/my-look'
   ```

4. Run `po sync`. It prints `building my-look`; a failure names the package and keeps the last error lines. Later syncs rebuild only when `package.json` or a file under `src/` changed.
5. Refresh the browser. Host fills and themes come with the rebuilt web client. If something still does not show, restart Po or, in Help mode, reload with `selfImprove.reload`.

Removing the entry from `presets.yaml` and syncing again turns the customisation off.

## 4. Check it

- Pick the theme under Settings → Appearance → Theme, "From your plugins".
- Look at the region you changed in the template the person uses. Check another template too if they switch.
- Make a fill throw on purpose once and confirm the default comes back.
- On the phone, check backdrops, composer fills and hex themes after the next `po sync` (the phone's native build also runs there).
- Report what you saw rendered separately from what only built.

## Limits and boundaries

- To see who owns a slot or fill in a running Po, use Help mode's `brain` namespace: `brain.graph({ kind: 'web' })`, `brain.node({ id: 'slot:composer-region' })`, `brain.slots()`. A declared fill is not proof it rendered; look at the page.
- Other host slots exist for features rather than looks (`home-apps`, `dashboard-tiles`, `rail`, `overlay`, `composer-actions`, `composer-menu`, `session-menu`, `page`, and more). Tiles are covered by `help-how-to-dashboard-extension`.
- Never patch another package: no importing its files, spoofing its plugin id, or overriding its components. If a change needs something the customisation points do not offer, say so, and either build a template or ask the owning package for a public hook.
