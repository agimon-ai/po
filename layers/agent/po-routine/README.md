# @agimon-ai/po-routine

`/po-routine` checks the applied profile and reconciles protected standing work with the session Task service. Each KPI has a stable key based on profile, routine and action IDs. Changing its objective, checks or target invalidates the definition. Objectives without KPI targets provide guidance only.

## Structure and lifecycle

The session root registers a completion hook and removes it at shutdown. The before-agent-start hook reports each local daily window separately. Task owns persistence, delegation and wake records. Routine never schedules a second wake. Existing unprotected tasks and historical counts are not proof.

Submit tool call IDs from the current run for strict review. Missing evidence or an unavailable reviewer leaves the run uncredited. Inspect prior external results before deciding on any further work.

Use Help and profileAdmin to manage definitions. Run the package build, typecheck, test and lint scripts to verify changes.
