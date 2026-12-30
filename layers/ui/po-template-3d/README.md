# Outback

Outback is a full-screen 3D camp for the Po web dashboard. The template ID remains `po-template-3d`. Elegant is still the default.

## Switch layouts

Open **Settings → Appearance → Layout** and choose **Check compatibility** for Outback. When this browser is ready, select Outback and save the change for the intended scope. Other browsers check their own WebGL2 support. A failed check does not change the saved layout. Native layouts are separate.

Select a crew member or their label to chat. Use **Crew** to find sessions beyond the visible stations. If graphics stop, keep the conversation open and choose **Retry**.

## Chat over the camp

Use **Actions** beside the message field for available session controls. Press Escape to dismiss the wheel without leaving the conversation. **Expand** shows the full timeline and **Collapse** returns to compact chat with the same draft.

**Tools** opens Activity for the current session. A document or task list can open in a session tab instead. **Back to session** returns from a tab to the conversation.

## Return to a previous layout

Open **More → Settings → Appearance → Layout**. Select the previous layout, such as Elegant or Advanced, and save for the same scope. If the scope previously inherited its layout, reset its override instead. No data migration is needed.

## Development

Run `pnpm build` to generate the web entry before typechecking. Run `pnpm typecheck`, `pnpm lint` and `pnpm test` from this package.
