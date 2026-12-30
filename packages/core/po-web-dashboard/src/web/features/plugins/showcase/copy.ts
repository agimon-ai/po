import type { useT } from '@agimon-ai/po-core/web';

import type { pluginShowcase } from './index';

// Keep literal keys and English defaults visible to the language extractor.
export function showcaseCopy(id: keyof typeof pluginShowcase, t: ReturnType<typeof useT>) {
  switch (id) {
    case 'image-gen':
      return {
        title: t('webDashboard.plugins.showcase.imageGen.title', 'Start with words'),
        detail: t(
          'webDashboard.plugins.showcase.imageGen.detail',
          'Describe the picture you want. Po creates it in the conversation.',
        ),
        note: t('webDashboard.plugins.showcase.imageGen.note', 'Requires a ChatGPT sign-in.'),
        caption: t('webDashboard.plugins.showcase.imageGen.caption', 'Illustration, not generated output.'),
        alt: t(
          'webDashboard.plugins.showcase.imageGen.alt',
          'A pink sun above jade mountains reflected in a still lake.',
        ),
      };
    case 'spreadsheet':
      return {
        title: t('webDashboard.plugins.showcase.spreadsheet.title', 'Check a budget'),
        detail: t(
          'webDashboard.plugins.showcase.spreadsheet.detail',
          'Open a workbook, mark the cells you want to discuss and ask Po to compare costs across quarters.',
        ),
        note: t(
          'webDashboard.plugins.showcase.spreadsheet.note',
          'Use an Excel workbook (.xlsx). Protected cells may be read-only.',
        ),
        caption: t(
          'webDashboard.plugins.showcase.spreadsheet.caption',
          'Example budget with a range marked for review.',
        ),
        alt: t(
          'webDashboard.plugins.showcase.spreadsheet.alt',
          'A spreadsheet highlights travel costs across three quarters.',
        ),
      };
    case 'team':
      return {
        title: t('webDashboard.plugins.showcase.team.title', 'Split up a project'),
        detail: t(
          'webDashboard.plugins.showcase.team.detail',
          'Ask one agent to investigate a problem and another to review the fix. Follow each assignment as it runs.',
        ),
        note: t('webDashboard.plugins.showcase.team.note', 'Choose agents available in this session.'),
        caption: t('webDashboard.plugins.showcase.team.caption', 'Example team activity.'),
        alt: t(
          'webDashboard.plugins.showcase.team.alt',
          'A reviewer is working, a scout is queued and a test run has failed.',
        ),
      };
    case 'browser':
      return {
        title: t('webDashboard.plugins.showcase.browser.title', 'Check a page'),
        detail: t(
          'webDashboard.plugins.showcase.browser.detail',
          'Ask Po to open a site, inspect the page and capture what appears after you fill a form.',
        ),
        note: t('webDashboard.plugins.showcase.browser.note', 'Private pages require a browser signed in to the site.'),
        caption: t('webDashboard.plugins.showcase.browser.caption', 'Simulated browser session, not a live page.'),
        alt: t(
          'webDashboard.plugins.showcase.browser.alt',
          'An example checkout with a delivery address field selected.',
        ),
      };
    case 'ios':
      return {
        title: t('webDashboard.plugins.showcase.ios.title', 'Try an app on a simulator'),
        detail: t(
          'webDashboard.plugins.showcase.ios.detail',
          'Install a simulator build, tap through a screen and capture the result or read the app logs.',
        ),
        note: t(
          'webDashboard.plugins.showcase.ios.note',
          'Requires an available iOS simulator and a compatible build.',
        ),
        caption: t('webDashboard.plugins.showcase.ios.caption', 'Simulated device, not a live screen.'),
        alt: t('webDashboard.plugins.showcase.ios.alt', 'A sample notes app in the iPhone simulator viewer.'),
      };
    case 'video-editor':
      return {
        title: t('webDashboard.plugins.showcase.videoEditor.title', 'Review a cut'),
        detail: t(
          'webDashboard.plugins.showcase.videoEditor.detail',
          'Preview a composition, check its timing and capture a still before rendering an MP4.',
        ),
        note: t(
          'webDashboard.plugins.showcase.videoEditor.note',
          'Works with HyperFrames compositions on this computer.',
        ),
        caption: t('webDashboard.plugins.showcase.videoEditor.caption', 'Simulated video timeline, not live footage.'),
        alt: t(
          'webDashboard.plugins.showcase.videoEditor.alt',
          'Two annotations on a six-second timeline with three scenes.',
        ),
      };
    case 'source-control':
      return {
        title: t('webDashboard.plugins.showcase.sourceControl.title', 'Review a change'),
        detail: t(
          'webDashboard.plugins.showcase.sourceControl.detail',
          'Compare versions of a file and leave feedback on the lines that need attention.',
        ),
        note: t('webDashboard.plugins.showcase.sourceControl.note', 'Open a workspace with a Git repository.'),
        caption: t('webDashboard.plugins.showcase.sourceControl.caption', 'Example code review.'),
        alt: t(
          'webDashboard.plugins.showcase.sourceControl.alt',
          'A Git diff with an inline comment and a draft on two changed lines.',
        ),
      };
    case 'calendar':
      return {
        title: t('webDashboard.plugins.showcase.calendar.title', 'Plan a recurring check'),
        detail: t(
          'webDashboard.plugins.showcase.calendar.detail',
          'Schedule an inbox review for weekday mornings, then check the agenda for the next run.',
        ),
        note: t('webDashboard.plugins.showcase.calendar.note', 'Creating or changing a schedule requires approval.'),
        caption: t('webDashboard.plugins.showcase.calendar.caption', 'Example agenda across workspaces.'),
        alt: t(
          'webDashboard.plugins.showcase.calendar.alt',
          'The agenda shows a weekday inbox review scheduled for 9 am.',
        ),
      };
    case 'template':
      return {
        title: t('webDashboard.plugins.showcase.template.title', 'Choose a layout'),
        detail: t(
          'webDashboard.plugins.showcase.template.detail',
          'Compare layouts and change how Po arranges conversations and the sidebar.',
        ),
        note: t(
          'webDashboard.plugins.showcase.template.note',
          'A workspace can use its own layout instead of the computer’s default.',
        ),
        caption: t('webDashboard.plugins.showcase.template.caption', 'Advanced'),
        alt: t(
          'webDashboard.plugins.showcase.template.alt',
          'A conversation between the session list and activity panel.',
        ),
      };
    case 'lang':
      return {
        title: t('webDashboard.plugins.showcase.lang.title', 'Change the interface language'),
        detail: t(
          'webDashboard.plugins.showcase.lang.detail',
          'Choose Vietnamese or Simplified Chinese for Po’s menus and controls.',
        ),
        note: t('webDashboard.plugins.showcase.lang.note', 'The language preference applies to this browser.'),
        caption: t('webDashboard.plugins.showcase.lang.caption', 'Example language settings.'),
        alt: t(
          'webDashboard.plugins.showcase.lang.alt',
          'Browser language options include English, Vietnamese and Simplified Chinese.',
        ),
      };
    case 'llm':
      return {
        title: t('webDashboard.plugins.showcase.llm.title', 'Use a model on another computer'),
        detail: t('webDashboard.plugins.showcase.llm.detail', 'Share access to models between your paired computers.'),
        note: t(
          'webDashboard.plugins.showcase.llm.note',
          'Sharing requires a connection to the computer providing the model.',
        ),
        caption: t('webDashboard.plugins.showcase.llm.caption', 'Example model sharing settings.'),
        alt: t(
          'webDashboard.plugins.showcase.llm.alt',
          'A connected provider and three paired computers with different availability.',
        ),
      };
    case 'template-3d':
      return {
        title: t('webDashboard.plugins.showcase.template3d.title', 'Meet your assistants in Outback'),
        detail: t(
          'webDashboard.plugins.showcase.template3d.detail',
          'Switch to a full-screen 3D landscape and choose a day or dusk view.',
        ),
        note: t(
          'webDashboard.plugins.showcase.template3d.note',
          'Requires WebGL2. Your phone keeps its current layout.',
        ),
        caption: t('webDashboard.plugins.showcase.template3d.caption', 'Example Outback layout preview.'),
        alt: t('webDashboard.plugins.showcase.template3d.alt', 'Five assistants gather around a campfire in Outback.'),
      };
    case 'model-guidance':
      return {
        title: t('webDashboard.plugins.showcase.modelGuidance.title', 'Give each model its own instructions'),
        detail: t(
          'webDashboard.plugins.showcase.modelGuidance.detail',
          'Set guidance by exact model ID in .po/model-guidance.yaml. Changes apply on the next turn.',
        ),
        note: t(
          'webDashboard.plugins.showcase.modelGuidance.note',
          'Repository guidance overrides home guidance for the same model.',
        ),
        caption: t(
          'webDashboard.plugins.showcase.modelGuidance.caption',
          'Example configuration, not a settings screen.',
        ),
        alt: t(
          'webDashboard.plugins.showcase.modelGuidance.alt',
          'A YAML file gives two models different instructions for staying focused and batching tools.',
        ),
      };
    case 'identity':
      return {
        title: t('webDashboard.plugins.showcase.identity.title', 'Give people their own sign-in'),
        detail: t(
          'webDashboard.plugins.showcase.identity.detail',
          'Let people use their own account or passkey to sign in to this computer.',
        ),
        note: t('webDashboard.plugins.showcase.identity.note', 'People need an account or a registered passkey.'),
        caption: t('webDashboard.plugins.showcase.identity.caption', 'Example account settings.'),
        alt: t('webDashboard.plugins.showcase.identity.alt', 'A signed-in account with its organization and role.'),
      };
    case 'sandbox':
      return {
        title: t('webDashboard.plugins.showcase.sandbox.title', 'Separate workspace sessions'),
        detail: t(
          'webDashboard.plugins.showcase.sandbox.detail',
          'Run work in a container to keep it apart from the rest of your computer.',
        ),
        note: t('webDashboard.plugins.showcase.sandbox.note', 'Applies to new sessions in the workspace.'),
        caption: t('webDashboard.plugins.showcase.sandbox.caption', 'Example workspace settings.'),
        alt: t(
          'webDashboard.plugins.showcase.sandbox.alt',
          'The sandbox switch is on for new sessions in a workspace.',
        ),
      };
    case 'design':
      return {
        title: t('webDashboard.plugins.showcase.design.title', 'Preview a component'),
        detail: t(
          'webDashboard.plugins.showcase.design.detail',
          'Find a button in your design system and render its story to check how it looks.',
        ),
        note: t('webDashboard.plugins.showcase.design.note', 'Previews require component stories in your project.'),
        caption: t('webDashboard.plugins.showcase.design.caption', 'Example component library.'),
        alt: t('webDashboard.plugins.showcase.design.alt', 'A searchable list of button and status badge stories.'),
      };
    case 'task':
      return {
        title: t('webDashboard.plugins.showcase.task.title', 'Track a longer job'),
        detail: t(
          'webDashboard.plugins.showcase.task.detail',
          'Break work into tasks and show which ones must finish before others can start.',
        ),
        note: t('webDashboard.plugins.showcase.task.note', 'The task list belongs to the current session.'),
        caption: t('webDashboard.plugins.showcase.task.caption', 'Example session tasks.'),
        alt: t(
          'webDashboard.plugins.showcase.task.alt',
          'Two active tasks, one waiting to report missing theme tokens.',
        ),
      };
    case 'ask-user':
      return {
        title: t('webDashboard.plugins.showcase.askUser.title', 'Choose between options'),
        detail: t(
          'webDashboard.plugins.showcase.askUser.detail',
          'Compare proposed layouts, pick one or suggest a change while Po continues unrelated work.',
        ),
        note: t('webDashboard.plugins.showcase.askUser.note', 'Po waits for your answer before acting on that choice.'),
        caption: t('webDashboard.plugins.showcase.askUser.caption', 'Example design question.'),
        alt: t(
          'webDashboard.plugins.showcase.askUser.alt',
          'A choice of three layouts with space to suggest another option.',
        ),
      };
    case 'coding':
      return {
        title: t('webDashboard.plugins.showcase.coding.title', 'Check a code change'),
        detail: t(
          'webDashboard.plugins.showcase.coding.detail',
          'Review findings on specific lines and see how to fix violations of your project’s architecture rules.',
        ),
        note: t('webDashboard.plugins.showcase.coding.note', 'Checks depend on the rules that apply to each file.'),
        caption: t('webDashboard.plugins.showcase.coding.caption', 'Example code check.'),
        alt: t(
          'webDashboard.plugins.showcase.coding.alt',
          'A review warning points to a console log in a source file.',
        ),
      };
    case 'web-search':
      return {
        title: t('webDashboard.plugins.showcase.webSearch.title', 'Check a current fact'),
        detail: t(
          'webDashboard.plugins.showcase.webSearch.detail',
          'Ask Po to compare sources and follow the links to read the original pages.',
        ),
        note: t(
          'webDashboard.plugins.showcase.webSearch.note',
          'Requires an internet connection. Some pages require a sign-in.',
        ),
        caption: t('webDashboard.plugins.showcase.webSearch.caption', 'Example search, not live results.'),
        alt: t(
          'webDashboard.plugins.showcase.webSearch.alt',
          'A sample result links to a design reference and includes a short excerpt.',
        ),
      };
    case 'workflow':
      return {
        title: t('webDashboard.plugins.showcase.workflow.title', 'Follow a background job'),
        detail: t(
          'webDashboard.plugins.showcase.workflow.detail',
          'Start a workflow, track its steps and see which runs are waiting for input.',
        ),
        note: t('webDashboard.plugins.showcase.workflow.note', 'A workflow needs to be defined before it can run.'),
        caption: t('webDashboard.plugins.showcase.workflow.caption', 'Example workflows in a session.'),
        alt: t(
          'webDashboard.plugins.showcase.workflow.alt',
          'Workflow cards show which runs are active, waiting or finished.',
        ),
      };
  }
}
