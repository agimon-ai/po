---
name: design-workflow
description: Use the Po design workflow for source-backed interactive story design, component discovery, token guidance, validation, and an approved implementation specification.
relations:
  - kind: requires
    skill: po-design-principles
  - kind: references
    skill: po-web-design
  - kind: references
    skill: po-mobile-design
  - kind: references
    skill: ux-flow
  - kind: references
    skill: codemode-how-to-style-system
---

# Source-backed design workflow

Use this workflow when a feature needs an interactive UI target before production integration, or when reviewing or polishing an existing surface. Clarify whether the request covers source, rendered appearance, design compliance, or runtime behavior before editing. The story is a target-state artifact, not a throwaway HTML mockup. Keep it deterministic and source-backed so it can be reviewed and later connected to real APIs, hooks, stores, and routes.

Load `po-design-principles` and the applicable `po-mobile-design` or `po-web-design` skill. For multi-step journeys, confusing choices, or conditional forms, load [ux-flow](../ux-flow/SKILL.md) before designing individual screens. In Po, use `codemode-how-to-style-system` and the `design` namespace through `exec` for tooling. Disclose missing rendering or annotation capabilities rather than silently installing dependencies or inventing successful renders.

## Keep context lean

Do not paste an entire component catalog, token list, or design-system manual into the conversation. In Po, load `codemode-how-to-style-system`, inspect `discover({ namespace: 'design' })`, and discover only what the current surface needs from `exec`:

```ts
return await design.appComponents({ appPath: '<project>' });
```

Use `design.sharedComponents`, `design.cssClasses`, `design.themes` and `design.metadata` for targeted shared-component, style, theme and exact-export discovery. Render with `design.componentVisual`: saved screenshots appear automatically in Activity, and `image()` is optional for agent inspection. On web with Author installed, the first screenshot click copies the saved PNG to persistent session artifacts and opens Author for image feedback. Originals stay in temporary output. Native and Author-absent clicks retain static image previews, without rebuilding the story. Save warnings leave inline render output usable but do not establish that evidence was persisted.

Outside code mode, the standalone `po-design` discovery commands remain compatible. This workflow is portable and does not require Pi, Po, Author, or MCP.

Use repository source as the authority for principles and managed tokens. In this repository, begin with:

- `docs/architecture.md#design` and, for mobile, `docs/architecture.md#native`
- `packages/core/po-web-components/README.md` or `packages/core/po-native-components/README.md`
- `packages/core/po-web-components/styles/theme.css`
- the applicable project `style-system.config.yaml`
- applicable Po Lint rule descriptions

The catalog is story-backed and may not include every exported component. Unknown components are unresolved, not proof that no component exists.

## Explore concepts (optional)

When the person requests concept images, ground them in the repository before generating them. Images communicate proposed flow and visual direction, never approved targets or fidelity baselines.

1. Name the existing surface being mirrored and the nearby screens that own the rest of the journey. Do not redesign host-owned headers, navigation, or tabs.
2. Read the real data and action contract. Map each proposed control to an available action, or label it as a capability gap.
3. Brief from Po's principles, color roles, type scale, and voice, using roles instead of hex values. Inspect and pass a fresh render of the nearest existing screen as the reference.
4. For a journey, show one complete numbered flow in a single image first, following `ux-flow`: visible decision-making information, actions, transitions, conditional states, and outcomes. Offer alternatives when requested; each must explain the whole journey and differ in flow or hierarchy, without decorative paint. Check the actual images against the guide, including one primary action, meaningful color, readable type, sentence case, and no decorative additions. Correct or flag deviations before presenting them.
5. Save concepts and comparison sheets as session artifacts outside repository source. List deviations and capability gaps beside them, separating verified facts from inference.

After the person chooses a concept, rebuild it as a deterministic story using existing components and tokens. Where the image and guide disagree, the guide wins.

## Design

1. Identify the project, user journey, states, interactions, permissions, and responsive constraints.
2. Inspect and reuse an existing shared or application component before creating one.
3. Define deterministic fixtures for loading, empty, error, populated, and interaction states.
4. Create a stable colocated story with a unique repository-consistent title, literal `style-system` and `mockup` tags, applicable application/theme tags, a `Playground` export, and meaningful state exports. Inspect existing `mockup` tags before treating a component as implemented. Follow the repository's story format, without installing Storybook just for this workflow. Keep the title, file path, and named exports stable through implementation. Build a deterministic, pure composition from existing primitives before extracting a presentational View. Keep API hooks, stores, router calls, SDK calls, and side effects in a Container outside the story. Do not simulate infrastructure to make a mockup appear functional.
5. Use the configured semantic tokens and primitives. Do not invent raw palette values or arbitrary scale values to make a screenshot look right.
6. Use story-local decorators for layout and theme. Build the interactive preview explicitly and inspect rendered appearance and actual interaction states separately. Review hierarchy, typography, spacing, contrast, focus and keyboard behavior, state coverage, and responsive constraints. Generated HTML is a disposable artifact.
7. Edit the underlying story or component source, never generated preview HTML.

Rendering and component capture execute trusted workspace source. Do not run a file-polishing or mutating design command during review unless the user explicitly asks for that edit.

## Check

Run the explicit bounded check for the target after the story and relevant styles change. In Po, use `exec`:

```ts
return await design.check({ targetPath: '<target-manifest.json>' });
```

Supply `reportPath` to save the report, then use `design.verify({ reportPath })` to detect stale evidence. Outside code mode, `po-design check --target <target-manifest.json>` remains available.

The check is static and bounded. It reports separately:

- confirmed policy violations, such as raw theme colors or arbitrary scale values;
- recognized static classes and managed tokens;
- unresolved dynamic expressions, custom selectors, missing imports, or unsupported configuration;
- checked inputs, coverage limits, tool versions, and fingerprints.

A Tailwind class being recognized does not make it compliant. A missing generated class does not by itself make a class invalid because marker classes and ordinary custom CSS may be valid. Dynamic expressions and incomplete CSS context must not be reported as clean.

Resolve all required findings. A successful build, typecheck, or image render is not a design-compliance result.

## Advisory Review

Story review is off by default. **Once per changed component** checks one fresh story image per implementation revision changed in the session, not every variant. Never render or request human review just for lint. Inspect exact evidence with `design.reviewStatus({ artifactId })`. When enabled, decide whether another state needs on-demand review with `design.review({ artifactId })`. Check each frame, missing evidence and finding against the intended behavior; treat disabled, ambiguous or degraded review as incomplete. AI review is advisory only. It never grants approval, removes `mockup` or authorizes implementation.

## Human Target Approval and specification

After checks pass, inspect the preview and ask the user to explicitly approve the exact target snapshot, including story/export, fixtures, rendering options, and evidence revision. Do not infer approval from an opened tab, silence, agent PASS, agent prose, or a model-written field. Record who approved which snapshot and when. Use `design.requestTargetApproval({ artifactId, summary, impact, checkReportPath })` on the main agent for a durable human decision. Pending, stale, unavailable and interrupted decisions grant nothing.

Freeze a separate immutable copy of the exact approved PNG in the repository's existing gitignored evidence location, for example `.tmp/design/<app>/<Surface>/approved/<Story>-<scheme>-<width>x<height>.png`. Activity screenshots follow session temporary-output retention and are not a substitute for these separately approved baselines. Never overwrite an approved baseline with a new render. Keep an evidence manifest alongside it with story path/export, deterministic fixture and state, viewport, color scheme/theme, render settings and tool versions, source commit and dirty-file digests, dependency digests, image digest, reviewer decision, and task reference when available. Link durable artifacts to the owning task when that capability exists; otherwise disclose local-only approval evidence. If source or render settings change, treat prior evidence as stale and seek approval of the revised target.

Only after explicit target approval, inspect the current implementation and write a bridge specification using session artifacts or Plan mode, reusing the repository's Plan review and acceptance conventions when available. The spec should map each approved target component, state, action, and route to:

- current API, hook, store, and route source references;
- reused, adapted, or new components;
- data and permission contracts;
- loading, empty, error, and responsive behavior;
- mock-to-production integration work;
- executable acceptance checks, sequence, non-goals, and unresolved decisions.

Keep targets, `design-check.json` reports, and frozen approved baselines in the existing gitignored `.tmp/design/<feature>/` directory (or in session artifacts and Plan mode). Never commit design targets, check reports, or bridge specs into `docs/specs/` or package `docs/` in git.

The target approval does not authorize implementation. Request separate implementation approval.

## Implementation and acceptance

After separate implementation authorization, extract the approved composition into a real View and connect a Container to production data and actions. Preserve the story identity, exports, fixtures, and render settings; update the story to exercise that same real View. Do not replace the approved design with an unrelated implementation story.

Capture a fresh implementation PNG under the matching scheme, viewport, fixture, and state, and compare it with the immutable approved baseline. Review differences rather than silently regenerating the baseline. Verify real loading, empty, error, permissions, interactions, responsive behavior, and API/store/router integration separately. An image comparison does not establish runtime correctness.

Report source checks, rendered evidence, and runtime verification independently. Track functional acceptance and visual fidelity as separate results. If the target is not explicitly approved, retain `mockup` and mark fidelity `BLOCKED`, even if authorized functional work proceeds. Remove `mockup` only after approved-target fidelity and applicable runtime acceptance are verified. Do not claim rendered or runtime results based on source inspection alone.
