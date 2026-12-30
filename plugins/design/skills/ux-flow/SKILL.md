---
name: ux-flow
description: Design an understandable end-to-end user journey before polishing individual screens. Use for confusing navigation, pickers, conditional forms, multi-step actions, or requests to show the complete UX flow in one image.
relations:
  - kind: requires
    skill: po-design-principles
  - kind: references
    skill: po-web-design
  - kind: references
    skill: po-mobile-design
  - kind: references
    skill: design-workflow
---

# Show the journey, not isolated screens

A person should understand what they can do, why they would choose it, what happens next, and where the result goes without remembering names or reading the agent's explanation.

Load `po-design-principles` and the applicable `po-web-design` or `po-mobile-design` guide. Use [design-workflow](../design-workflow/SKILL.md) for source-backed stories, approval, and implementation acceptance. This skill adds journey design, not a replacement approval process.

## Ground the flow

1. Identify the person's goal, starting surface, and useful final outcome. Clarify product decisions that change the journey before inventing behavior.
2. Read the existing screens, data, actions, permissions, and navigation. Reuse their components and tokens. Keep host-owned navigation outside the redesign unless requested.
3. For each transition, name the current screen, information needed, user action or system event, next state, and owning session or resource. Separate verified behavior from proposed behavior and missing capabilities.
4. Use one consistent example across the whole journey. Do not change names, inputs, or outcomes between frames to make the design look plausible.

## Understanding comes before choosing

- In a picker, show a name plus a plain-language purpose and expected outcome. A bare name, icon, or tag assumes the person already remembers what it is.
- Preview the information needed to decide before asking for commitment: what it does, its steps, required inputs, outputs, and material side effects or permissions. Keep this information visible, not buried under Advanced.
- On wide screens, a list with a detail preview lets people compare without losing their place. On narrow screens, use a detail view with an obvious return to the preserved list.
- Clicking a list item previews it; a clear action such as **Configure run** commits to the next step. Previewing must not execute it.
- Use available descriptions and declared metadata. Do not invent promised outputs, costs, durations, or capabilities. Mark missing information honestly.

## Forms follow the choice

- Show only fields applicable to the selected item and values. Establish actual dependency rules from the contract or ask for them; do not invent conditional behavior.
- Show contrasting selections in the flow so the person can see which fields appear, disappear, or become required. Explain how incompatible values are cleared or excluded from submission, without silently discarding useful edits.
- Keep required decisions visible. Optional technical overrides may sit under Advanced; a required prompt must not be hidden as optional instructions.
- Put persistent labels and readable help beside their controls. Use appropriate input types, explain validation at the field, and preserve entered values on errors and back navigation.
- Use comfortably sized shared controls and buttons, meeting the platform's touch-target guidance. Do not use tiny link-sized primary actions. Keep keyboard focus, accessible names, and one clear primary action per state.

## Draw the complete flow in one image

Show the entry point, browse-and-understand state, configuration, submission feedback, progress, outcome, and return path as applicable. These are journey stages, not a requirement to add a screen for every stage. Remove unnecessary transitions.

- Use numbered screen fragments with arrows labelled by the actual click or system event. Make the reading order unambiguous.
- Draw the necessary information inside the screen. A caption saying "view details" is not a detail view, and prose outside the image does not fix missing UX.
- Give the decision-heavy screen enough space to read. Do not shrink it into an illegible thumbnail to fit more frames.
- Show the main path and relevant side paths: no choices, changed selection, missing input, permission denial, cancellation, failed submission, or failed work. Show where each path returns and what data survives.
- Distinguish **requested**, **running**, and **completed**. Show successive states as transitions of the same item, not duplicate items. Never imply success before confirmation or completion on a pre-execution preview.
- Show where work lives after submission and how the person opens its progress, logs, agent conversation, or outputs. Make any session or resource switch explicit. Do not invent retry, recovery, or cancellation support.

Example: **Activity entry → browse workflows with visible details → configure this workflow → launch requested → open the running workflow → inspect jobs and outputs**. Switching to a workflow with no inputs removes irrelevant fields; invalid required input stays in the form with an explanation.

If image generation is requested, load `codemode-how-to-image-gen` in Po, use `imagegen` through code mode, and pass a fresh inspected render of the existing surface as reference. Generate one coherent storyboard first, not disconnected layout alternatives. Alternatives, when requested, must each explain the full journey. Save concepts as session artifacts and label them as proposals. If image generation is unavailable, disclose it instead of claiming a generated image.

## Review the actual image

Before presenting it, trace the journey as someone unfamiliar with the product:

- Can I find the entry point and understand each choice without recalling its name?
- Is the decision-making information visibly present before configuration or execution?
- Can I follow every arrow and tell what I click, what changes, and where I land?
- Do changed selections show the right fields, with usable controls and clear validation?
- Can I distinguish waiting from running, find the result, and recover from a failure?
- Are statuses, copy, colours, and actions truthful and consistent with the source contract?

Inspect generated pixels, not only the prompt. Correct or explicitly flag missing details, misleading status icons, invented controls, unreadable labels, and colours used with the wrong meaning. When feedback says a step is missing, revise the image itself rather than explaining an invisible step or asking the person to choose between unclear layouts.

A concept image establishes neither functionality nor design-system compliance. After the person chooses a direction, rebuild it as deterministic interactive stories using the real components, preserving the journey and conditional states. Obtain explicit approval of rendered story targets through `design-workflow`; concept preference is not target approval or implementation authorization. Report source checks, rendered appearance, functional acceptance, fidelity, and runtime verification separately.
