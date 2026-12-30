---
name: codemode-how-to-environment
description: Read the active environment and generation before environment-sensitive work.
---

# Check the session environment

Run `return await environment.status();` in exec. This reads only. Check the active key, whether it follows the host preference, and the generation. A missing status is not evidence of Default. Stop work tied to a generation if it changes.

Only a person switches a session, signs in or enters secrets. For catalog or declared nonsecret setting changes use Help and discover `environmentAdmin`. Do not route a refused request to another environment.
