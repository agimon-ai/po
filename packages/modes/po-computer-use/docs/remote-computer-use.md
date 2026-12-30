# Remote computer use

The agent requests a grant for one window or the whole desktop through Po approval. An owner can approve from a signed-in browser or native client without a second confirmation. The desktop host still checks local opt-in, OS permissions, target identity, and grant lifetime. Only one session can hold control at a time.

The channel reports `inactive`, `awaiting_confirmation`, `activating`, `active`, `stopping`, or `failed`. After approval, `awaiting_confirmation` means Po is waiting for Desktop to start, not asking for another approval. Busy is not a grant phase.

In Activity, look for **Po is controlling {target}**, with the approved window or desktop in place of `{target}`. Use **Cancel** while starting or **Stop computer use** while active. There is no separate activation route or setup form. Finished recordings are delivered through session artifacts.
