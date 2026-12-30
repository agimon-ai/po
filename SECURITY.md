# Security policy

Po is alpha software, and its configuration is not just data. Extensions,
remote Git and npm plugins, hooks, MCP stdio commands, workflows, and shell
commands all run code. Po also ships native binaries and can launch other
agent frontends. Read a configuration the way you would read a shell script
before running it.

## Supported versions

Security fixes go into the latest published alpha. Earlier alphas are not patched.

| Version                              | Supported |
| ------------------------------------ | --------- |
| latest published alpha (`*-alpha.*`) | Yes       |
| earlier alphas                       | No        |

## Reporting a vulnerability

Keep security reports out of public issues.

Open this repository's **Security** tab and choose **Report a vulnerability** to
send a private report to the maintainers.

Include the affected version, platform, steps to reproduce, and what an attacker
could do. Send what you have. A proof of concept helps, but is not required.

Expect an acknowledgement within 5 working days. This is a single-maintainer
alpha project, so please allow up to 90 days for a fix before public disclosure.
Tell us about any earlier disclosure plans so we can coordinate.

## Scope

In scope:

- The published `@agimon-ai/po*` packages and this repository's source.
- Configuration parsing that lets a repository-level file escalate beyond what its scope should allow.
- Synchronized runtime state, session storage, and trust material under the Po home (normally `~/.po/`).
- Authentication, authorization, and executable-input handling in Po's server and clients.

Out of scope:

- Code you configured Po to run. Running configured extensions, plugins, hooks,
  MCP servers, and shell commands is the purpose of the tool, not a vulnerability.
  See [Security and data boundaries](docs/security.md).
- Vulnerabilities in upstream projects. Report those to their maintainers: Pi
  (`earendil-works/pi`), RMUX (`Helvesec/rmux`), RTK (`rtk-ai/rtk`),
  `cloudflared` (`cloudflare/cloudflared`), and `agent-desktop`
  (`vercel-labs/agent-desktop`).
- Findings that require an attacker to already have write access to your repository,
  your Po/Pi home directories, or your shell.

## Bundled binaries

Two distribution surfaces bundle prebuilt third-party binaries:

- **npm Runner packages** ship prebuilt RMUX and RTK binaries under
  `packages/utils/po-runner-{rmux,rtk}-*/vendor/`.
- **Po Desktop** bundles `cloudflared` (for remote tunnels) and, on macOS arm64,
  `vercel-labs/agent-desktop` (for semantic computer-use actions) alongside Po's
  own compiled `po-computer-use-helper`.

[Security and data boundaries](docs/security.md#bundled-binaries) records where bundled binaries
come from, how their checksums are verified, and what they can do. Po Desktop is maintained separately.
Report third-party binary vulnerabilities upstream, and let us know so we can pin a fixed version.
