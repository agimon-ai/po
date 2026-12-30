---
name: help-how-to-notification
description: 'Configure the notification idle check model, thinking and delay, verify settings, and troubleshoot a plain finished notice.'
---

# Configure the notification idle check

In **Settings > Notifications**, enable the idle check (off by default), choose the idle check model and set the wait in seconds. Each eligible check costs one model call. The model is a Model choice: a tier name (`fast`, `standard` or `strong`) follows your Model tiers settings, while Custom pins an exact `provider/model-id` with an optional `notifications.idleCheckThinking`. Unset uses the Fast tier, then higher tiers, then the session model. A custom model is tried first and the Fast tier chain covers it when it is unavailable. A failed or timed-out call is not retried: Po falls back to the plain finished notice.

Workspace `.po/config.yaml` overrides host settings per key. For example, to control thinking as well, merge these keys into the chosen config file (see `help-how-to-config`):

```yaml
notifications:
  idleCheck: true
  idleCheckModel: provider/model-id
  idleCheckThinking: low
  idleCheckDelaySeconds: 180
```

Replace the example model with one the host can serve. Restart the session for model, thinking or delay changes. Verify the effective settings in Settings, then let a top-level session outside Goal mode settle after at least ten conversation messages with no background work. After the quiet delay, check auxiliary usage. A question should trigger a needs-input notice rather than a finished notice.

In Help mode, load `codemode-how-to-notification-settings`. Use `notificationSettings.read()` to compare saved and active toggles. `notificationSettings.reload()` refreshes toggles in this session only. With person approval, `notificationSettings.set()` changes one toggle at a time, including `idleCheck` or `idleCard` (optional feedback cards while checking), not model, thinking or delay. Other running sessions need a reload or restart for toggles.
