# Changelog

All notable changes to AutoAIDev are documented here.

## [1.0.411] — 2027-01-01

### Changed
- **Bundles the AutoDev CLI 1.10.33 shared core.** When the office sends the same skills again on reconnect, the agent no longer rewrites them or reloads the provider, and it reports its skill version on connect so an office that supports it can answer with a short "unchanged" note instead of resending every skill.

## [1.0.410] — 2027-01-01

### Changed
- **Bundles the AutoDev CLI 1.10.32 shared core.** The Claude model catalog lists the current family first, and the default Claude model is Opus 5.5 (`claude-opus-5-5`).
- **Claude model menu.** Claude Code now offers Fable 5.2, Opus 5.5, Sonnet 5.5, and Haiku 5.5 (1M context), then Opus 5, Opus 4.8, Sonnet 5 (1M), and Haiku 4.5 (200K). Each menu label shows its context window. A model id already saved in settings stays selected. The Copilot menu is unchanged.

## [1.0.409] — 2026-12-31

### Changed
- **Bundles the AutoDev CLI 1.10.31 shared core.** Two instant messages with the same text are both delivered, hook commands find Node.js in common install locations when it is not on `PATH`, and processes the CLI starts no longer inherit `ELECTRON_RUN_AS_NODE`.

### Fixed
- **Hook upkeep on activation.** In CLI 1.10.31 the Claude and Copilot hook checks only answer yes or no, so activation now runs the CLI's hook repair first. It rewrites AutoDev hook commands that do not run node, drops obsolete hook events, and refreshes stale `.autodev/scripts/hook-*.mjs` files, as before. Hooks are then reinstalled when either side is not current.

## [1.0.408] — 2026-12-31

### Security
- **Build tooling only.** minimatch is now 11.0.31 for the packages that install 11.x (GHSA-p9q2-3w37-w9wr), and test-exclude's glob is now 15.0.20 (GHSA-w4g8-mp59-hhc3). None of these ship in the extension, and the bundled CLI is still 1.10.30.

## [1.0.407] — 2026-12-30

### Changed
- **Bundles the AutoDev CLI 1.10.30 shared core.** Skills the office assigns load before the agent's first turn, and a skill of your own with the same name is never replaced. A provider outage that only shows as a stalled turn now waits instead of failing the task. Grok session history is kept small. Hook commands never point at an editor or app binary, so a hook can no longer open a VS Code window on every tool event.

## [1.0.406] — 2026-12-29

### Changed
- **Bundles the AutoDev CLI 1.10.29 shared core.** An agent whose office key was revoked now backs off instead of reconnecting in a tight loop, and replies that need an SSO sign-in or report an expired token get clear messages.

## [1.0.405] — 2026-12-29

### Security
- **The extension now needs a trusted workspace.** It runs a project's MCP servers and agents, so it stays off in Restricted Mode until you trust the folder.
- **Safer MCP install checks.** The install-status check only runs known package runners with strictly checked package names, and never passes command or argument text from a workspace's `.mcp.json` through a shell. Package names for the Install button must follow npm naming rules.
- **No HTML from outside values.** Model names and other values that come from outside the extension are no longer inserted into the sidebar as HTML.
- **Bundles the AutoDev CLI 1.10.28 shared core.** MCP install checks never use a shell, the git panel refuses option-like refs, the file browser refuses to change settings, hooks and MCP config files, backup restore skips hooks and protected files, and error output is redacted more reliably.

## [1.0.404] — 2026-12-27

### Changed
- **Bundles the AutoDev CLI 1.10.27 shared core.** When a grok agent's backend is recycled, browsers that its MCP servers started (for example the Chromium that Playwright MCP launches) are now stopped with their server instead of being left running, and their memory is counted with the agent's other child processes. The loop also stays responsive while it waits for those processes to exit. Linux only.

## [1.0.403] — 2026-12-27

### Changed
- **Bundles the AutoDev CLI 1.10.26 shared core.** A grok-acp agent that failed every turn in under a second now shows why each turn failed, stops early when the same failure repeats, and gets a fresh backend session after two instant failures in a row instead of staying stuck. Memory checks no longer count or stop daemons an agent detached.

## [1.0.402] — 2026-12-26

### Changed
- **Bundles the AutoDev CLI 1.10.25 shared core.** Its one change is for the standalone CLI, which no longer exits on its own while it waits for you to sign in again; inside VS Code the loop behaves as before.

### Fixed
- **Save All & Sync on a folder the AutoDev app manages writes the MCP servers you turned on.** The Tools tab could stay on "Saving…" and leave `.mcp.json` holding only the office entry. It now writes every enabled built-in, user, and custom server into `.mcp.json` beside that office entry, and into `.vscode/mcp.json`, `opencode.json`, and `.grok/config.toml`; those files are added to `.git/info/exclude`, and one git tracks is not written. On Windows the built-ins start through `cmd /c npx`. The office entry stays as the app wrote it. Unticked servers are left out of those files; a saved credential for one stays in `.autodev/mcp-disabled.json`. A Grok server already in `.grok/config.toml` that this save did not enable is kept. The panel then says how many servers were saved. A `.mcp.json` that does not parse is left unchanged, and the panel shows the error instead of "Saving…".

## [1.0.401] — 2026-12-26

### Changed
- **Bundles the AutoDev CLI 1.10.24 shared core.**
  - Office-pushed MCP configs can carry `{"$cred": …}` placeholders, which are resolved through signed grants instead of shipping the secret in the push.
  - The pushed-MCP safety check allows `docker -e NAME` (forwarding a variable by name).
- **A folder connected with `autodev connect --mcp-only` no longer auto-starts a loop.** It is driven by your own MCP session, whatever `autoStartLoop` says. The status shows it is connected via MCP, a loop running elsewhere still shows as online elsewhere, and a manual Start loop asks first.
- htmlparser2's `domutils` is pinned to the patched 4.1 line.

### Fixed
- **A repeated OAuth redirect no longer signs you out.** The browser page that finishes Connect opens the editor on its own and also offers Open again. The sign-in service treats a second use of that code as a replay and revokes the key it just issued. The editor now exchanges the code only while that sign-in is still pending, takes the pending record before the token request, and ignores a repeated, unknown, or expired redirect. A second window cannot redeem the same code. If the token request never reaches the service, Open again can try the same code once. A key the service already issued is kept if Connect is started again while that request is still running. Any other failure asks you to start Connect again.

## [1.0.400] — 2026-12-23

### Changed
- **Bundles the AutoDev CLI 1.10.23 shared core.**
  - MCP servers the office pushes with `enabled: false` are no longer loaded, and their keys are not kept. Servers the office lists as removed are unloaded from every provider config, while servers you added yourself stay. A push that carries a removed list is merged instead of replacing the whole set. Older office pushes behave as before.
  - The office file browser refuses `.autodev/settings*.json`, the legacy `.vscode/autodev.json`, `.env*` files and any file that holds the agent's key (including hardlinks, renamed parent folders and base64 copies). A folder can opt back in locally with `autodev config set fileBrowserSecrets true`.

## [1.0.399] — 2026-12-23

### Changed
- **Bundles the AutoDev CLI 1.10.22 shared core.**
  - Task results and failure text sent to the office are redacted before they are cut to length, so a token or key split by the cut no longer leaks its tail.
  - Values that are meant to be the secret are sent unchanged: `vault_set`, `write_file` and `set_mcp_servers` arguments.
  - Bare `API_KEY=`, `TOKEN=`, `PASSWORD=` and `SECRET=` assignments are redacted. The env-variable rule is anchored, so long uppercase runs no longer slow redaction down.
  - **Check MCP setup** (the bundled doctor) no longer applies a folder's MCP env to its version probe. It masks keys in the command lines it reports, and package names such as `task-master-ai` stay intact.
  - An ACP agent or grok keepalive whose binary is missing fails at once, instead of waiting out a 120-second timeout or crashing.
  - Claude session lookup finds workspaces whose path contains `.`, `_`, a space or `/-`. The Claude project folder name is now encoded the way Claude encodes it, and the old name is still tried as a fallback.

## [1.0.398] — 2026-12-22

### Added
- **AutoDev: Check MCP setup.** Runs the bundled CLI's `autodev mcp doctor` for the open folder and shows the report in an MCP setup panel (and the AutoDev output channel). When the doctor marks a broken npx copy of AutoDev as repairable, **Repair** runs `autodev mcp doctor --repair` and nothing else. The Pixel Office and SyntheticMem cards show a **Check MCP setup** link when that check says a server will not start, or its connection timed out or failed.

### Fixed
- Doctor output (panel, output channel, headlines, and the MCP notification) redacts secrets with the CLI's shapes: env `*_API_KEY` / `*_TOKEN` / `*_SECRET` / `*_PASSWORD`, JSON `apiKey` / `token`, `X-Api-Key` and `Bearer`, passwords in URLs, JWTs, and `agt_` / `pat_` / `msk_` / `sk-ant-` / `sk-` / `gh*` / `github_pat_` / `AIza` / `xox*` / `AKIA` / Stripe keys. A prefix only matches at a boundary, so `task-master-ai` and `desk-booking` stay intact, and `code: 1` is not a secret.
- A passive check that fails waits a minute, then two, doubling up to 30 minutes, and a success starts that wait over. It is not retried on every redraw.
- The bundled doctor runs in a child process (`mcpDoctorWorker`), including a full check, so it does not block the extension host. A JSON report that child has already printed is kept if the process stays alive, and the child is then stopped.
- Resolving the CLI ignores relative `PATH` entries.
- The MCP setup panel allows no local resources (`localResourceRoots: []`). Closing it disposes it; panels are not kept for the life of the extension.
- The CLI version probe waits 10 seconds. A probe that still times out falls back to the bundled doctor.
- The Repair prompt is shown once per finding. Check again does not open it a second time; the panel button still repairs.
- A Claude `lastError` with no timestamp is not treated as a failure from today.
- An AutoDev on PATH older than `mcp doctor` (it answers `unknown option '--json'` or `unknown command`) no longer fails the check. The bundled doctor runs instead, and that PATH CLI is not started again on every passive check.
- Repair and Check again keep working while the Repair prompt is open. The prompt is modal and does not leave the panel busy.
- Repair says when a broken copy was left in place because it is in use, instead of "Nothing needed deleting."
- The Check MCP setup link stays off when the latest start already connected, and when the only warning is a project `MCP_TIMEOUT` hint.
- The Pixel Office card shows the installed extension version (`v1.0.398` and a tooltip), so a window pinned to an older VSIX is visible without opening the marketplace.

## [1.0.397] — 2026-12-22

### Changed
- **Bundles the AutoDev CLI 1.10.21 shared core.** Nothing changes in the extension itself. The CLI's new `autodev mcp doctor` checks that a workspace's AutoDev and npx MCP entries will start; run it from a terminal.

## [1.0.396] — 2026-12-22

### Added
- **Pixel Office card in the sidebar, above the Start button.** Not connected: one line of help, **Sign in** (to Pixel Office), **Self-hosted…** and **Paste invite link**. Connected: the office, the agent, the server, a masked key hint (`agt_…9f2c`, never the key) and the live status (Online, Connecting…, Offline), with **Open office**, **Switch office** and **Disconnect**. Disconnect asks first, stops a running loop, then removes this folder's office binding, its OAuth secret and the office MCP entry. The agent's key is not revoked; the agent stays in the office.
- **"Already connected" detection from every source:** `.autodev/settings.json` (written by `autodev connect`, a pasted invite or the CLI), the OAuth secret in SecretStorage, attached folders and office character folders run by the AutoDev app, and the live connection (this window's loop, or another AutoDev process's presence lock). When sources disagree the card shows the key the loop really uses. Folders the AutoDev app manages show their office but leave Switch and Disconnect to the app.
- **SyntheticMem shows when it is connected.** With a sign-in or a key it says "Connected as <agent>" with a masked key hint and Disconnect, instead of asking you to sign in again. A free demo key says when it expires. The header shows Connected, Demo key or Off.
- **Feedback at the button.** Sign-in shows a spinner and a Cancel link while the browser is open, then a clear message and **Try again** after a cancel or a timeout.
- **The card tells you when the running agent is behind.** After switching office while the agent runs, the card says **Restart to switch** and offers **Restart agent**. Switch office asks first, then restarts the agent in the new office. A key the office refuses (401/403) shows **Key rejected** with **Sign in again**.

### Changed
- The office invite link, the office key, and MCP headers and env values with secret names (the same rules as the deployer: `API_KEY`, `*_TOKEN`, `*_PASSWORD`, `DB_PASS`, `*_PWD`, `*_CREDENTIALS`, `SESSION_COOKIE`, `*_DSN`, …; not `SORT_KEY`, `PRIMARY_KEY`, `CACHE_KEY`, or a number under `MAX_TOKENS`) no longer reach the sidebar webview: it gets a masked value, and saving the mask keeps the saved value. A masked field selects all when you click it. Text typed or pasted next to the mask keeps only the new value, or the field shows what to fix; a mix is never saved. Values that were never masked are saved exactly as typed, and a renamed custom MCP server keeps its hidden keys. The free demo key is turned on by the extension itself.
- Settings: a new invite link binds with the same connect code as Paste invite link, and clearing a saved link runs Disconnect (which asks first). Settings saves never write the office binding fields themselves.
- Folders the AutoDev app manages keep their office binding: the Connect command, the Settings tab's sign-in button and the invite-link field leave them alone.
- Disconnect checks `settings.json` first and replaces it in one step. A file with comments or one that does not parse is left as it is, with the keys to remove by hand, and the sign-in is kept.
- Disconnect for SyntheticMem asks first and says whether it revokes the key. **Turn on** keeps the sign-in record, so a later Disconnect can still revoke it.
- The loop row says **Not running** and **Running — waiting for tasks…**, in the card's words.

## [1.0.395] — 2026-12-22

### Changed
- **Bundles the AutoDev CLI 1.10.20 shared core.** PR-mode runs keep their own scaffold files (including the Copilot hook settings) out of commits, also across a rebase or restore and on a fresh clone, and the PR lists any commits that were rewritten.

## [1.0.394] — 2026-12-21

### Security
- **OAuth tokens stay in the workspace that connected.** Office and SyntheticMem secrets are keyed by the workspace folder, and Connect git-ignores every file the CLI writes a bearer into, including `.grok/`. Remove revokes a SyntheticMem key only when it is this workspace's own sign-in token.

### Changed
- **Bundles the AutoDev CLI 1.10.18 shared core.** Follow-up PR runs survive a rebase and a differing `.gitignore`.

### Added
- **One-click Connect for Pixel Office and SyntheticMem.** AutoDev: Connect signs in with the browser (OAuth 2.0 authorization code + PKCE, public client `autodev-vscode`, no client secret). Pixel Office (`scope=office`) stores the agent connection the same way a pasted invite link does. SyntheticMem (`scope=memory`) stores the agent key the same way the hosted-memory panel does. Pasting a setup URL or WebSocket URL is still there. Self-hosted offices use an https address (http only for 127.0.0.1). The redirect is the editor's own link (`vscode://`, `vscode-insiders://`, `cursor://`, or `windsurf://` `autoaidev.autoaidev/connect`), including a remote or web window, so the browser can return to the extension host. An editor whose scheme is not on that list uses `http://127.0.0.1:<port>/callback`.

## [1.0.393] — 2026-12-21

### Changed
- **Bundles the AutoDev CLI 1.10.17 shared core.** A Grok or opencode task that makes no progress for 3 turns now gets one more try in a fresh conversation before it is set aside.

## [1.0.392] — 2026-12-21

### Fixed
- **Bundles the AutoDev CLI 1.10.16 shared core.** Instant messages to a Grok or opencode agent no longer pile up and get answered again every turn. A message counts as delivered once the model has it; it is retried at most 3 times and dropped after 2 hours.

### Added
- **A loop that makes no progress pauses.** After 6 turns with no closed task, no new message, no commit and no file change, the office shows it as paused, with Resume and Fresh conversation.
- **Fresh conversation.** `/new`, or the office's Fresh conversation button, starts the agent on a new conversation with an empty message queue.

## [1.0.391] — 2026-12-20

### Added
- **Sign in to Grok or Claude from the office.** When the login is missing on this computer, the office's owner can sign in from the browser; the login itself stays here.

### Changed
- **Bundles the AutoDev CLI 1.10.15 shared core.** A missing login no longer fails the task: the loop waits with it and continues by itself after a sign-in, also one you do by hand.

## [1.0.390] — 2026-12-20

### Security
- **Dependency vulnerabilities fixed.** `@opencode-ai/sdk`, which pins a `cross-spawn` with Windows command and argument injection flaws (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f), is no longer used: AutoDev starts and talks to `opencode serve` itself. `glob`, `minimatch` and `semver` (development only) are updated too.

### Changed
- **Bundles the AutoDev CLI 1.10.14 shared core.** Claude telemetry and opencode session sharing are off by default, old Claude transcripts are bounded, Claude's Remote Control keeps working, and `.autodev/messages/` keeps the newest 300 messages (was 100).

### Fixed
- **opencode-sdk works in the packaged extension when native ACP is unavailable.** The server fallback needed a package that was never shipped in the extension.

## [1.0.389] — 2026-12-20

### Changed
- **Bundles the AutoDev CLI 1.10.10 shared core.** opencode-sdk no longer leaves orphaned `opencode serve` processes behind on error/cancel paths (each held ~400 MB): the server is now reaped SIGTERM → SIGKILL, and orphans left by a crashed host are swept before a new server starts. `.autodev/messages/` is now bounded (old combined `temp_*` files and all but the newest 100 `MESSAGE_*` files are removed; attachments are never touched). The "Clean Up After Work" pillar now tells agents to stop, by PID, every dev server and watcher they started (vite, `php artisan serve`, `http.server`, `next dev`, watchers).

## [1.0.388] — 2026-12-19

### Changed
- **Bundles the AutoDev CLI 1.10.5 shared core.** A new agent-profile pillar, "Clean Up After Work", is on by default for every agent: before reporting a task done, the agent closes the browsers, dev servers, Xvfb displays and background processes it started, and deletes their temp profiles. Also carries 1.10.4: `hooks-events*.jsonl` logs are capped (default 50 MB) and pruned automatically instead of growing without limit. The agent profile and skills are re-synced from the CLI.

## [1.0.387] — 2026-12-18

### Changed
- **Bundles the AutoDev CLI 1.10.3 shared core.** When the AI provider is down (HTTP 5xx, "Service Unavailable", overloaded, connection errors), the agent keeps its task and waits for the provider to come back, trying again at growing intervals up to 5 minutes apart, for up to 6 hours (`providerOutageMaxMinutes`). The office shows "Waiting for Grok" instead of Failed. Outages no longer use up the retry budget, and tasks an outage already failed in the last 24 hours are put back in the queue once. The agent profile and skills are re-synced from the CLI.

## [1.0.386] — 2026-12-18

### Changed
- **Bundles the AutoDev CLI 1.10.2 shared core.** An instant message from a teammate is now reported back to the office as delivered (Sent → Delivered), and a message your agent already read through the office is not handed to it a second time. Stopping a grok or opencode agent no longer sends instant messages that were waiting behind the stopped turn: they go out with its next real turn. The agent profile and skills are re-synced from the CLI.

## [1.0.385] — 2026-12-18

### Changed
- **Bundles the AutoDev CLI 1.10.1 shared core.** The extension now writes the same project .gitignore list as the CLI, so .grok/, .claude/, .opencode/, the Copilot CLI settings, .vscode/autodev.json, SOUL.md, LESSONS.md and .env stay out of git. The agent profile and skills are re-synced from the CLI.

## [1.0.384] — 2026-12-17

### Changed
- **Bundles the AutoDev CLI 1.10.0 shared core.** The office can no longer turn on accepting MCP servers that run programs on your computer. If you want that, run `autodev config set mcpUpdateEnabled true`. Plain http servers from the office, such as your character's memory, now work without it. The agent profile and skills are re-synced from the CLI.

### Fixed
- **A task loop no longer restarts when the office sends MCP servers it already has.**

## [1.0.383] — 2026-12-17

### Changed
- **Bundles the AutoDev CLI 1.9.2 shared core.** In an attached folder (your own project), a task loop now resumes only the session it stored itself, so it can't join a conversation you have open there. The agent profile and skills are re-synced from the CLI.

## [1.0.382] — 2026-12-16

### Changed
- **Bundles the AutoDev CLI 1.9.1 shared core.** In an attached folder, only AutoDev's private `.autodev` files (settings, MCP and provider configs) have to stay out of git. A team can now commit `SOUL.md` and the other shared character files. Matching the private files ignores case and supports globs. The agent profile and skills are re-synced from the CLI.

## [1.0.381] — 2026-12-16

### Changed
- **Bundles the AutoDev CLI 1.9.0 shared core.** This adds attaching an office character to an existing folder or running agent, and changing the team leader at any time (`autodev office --set-leader` / `--clear-leader`). The agent profile and skills are re-synced from the CLI.

### Fixed
- **The extension leaves an attached folder alone.** In a folder the AutoDev app attached to an office character (your own project), activation no longer applies bypass permissions, writes config, installs hooks or plugins, or auto-starts a loop. "Start task loop" points you to the AutoDev app instead.
- **Saving settings follows the folder's git-ignore mode.** An attached folder's `.gitignore` is never edited, and `.autodev/` always goes into `.git/info/exclude`. The `exclude` and `off` modes are honoured, and `gitignore` (the default) behaves as before. An unparseable `.autodev/settings.json` is no longer overwritten; you get a warning instead.
- **An unparseable or commented `.vscode/settings.json` is left untouched** instead of being rewritten from scratch. The refusal is recorded in `.autodev/warnings.json`.

## [1.0.380] — 2026-12-11

### Changed
- **Bundles the AutoDev CLI 1.6.0 shared core.** The task loop, TODO handling, providers and hooks now come from CLI 1.6.0. Every in-process loop also runs the CLI's harness engine (a hook bus plus a task registry). It writes its state under `.autodev/harness/` and the current turn to `.autodev/current-turn.json`. Set `AUTODEV_HARNESS_ENGINE=0` to turn the engine off. The agent profile and skills are re-synced from the CLI.

## [1.0.379] — 2026-12-11

### Fixed
- **Connect to Office brings the pixel-office MCP server back after a deprovision.** This version bundles CLI 1.4.225. `autodev deprovision` now records `pixel-office` in `disabledBuiltinMcp` so later syncs don't re-add it. An explicit Connect from the extension clears that opt-out, both when you connect to a different office and when you reconnect to the same one.
- **The "resume session" toggle sticks.** Changing it in the sidebar now records it as your explicit choice, so the loop's one-time `resumeSession` migration no longer flips it back. Sidebar saves also keep the CLI's record of explicit settings.

## [1.0.378] — 2026-11-26

### Fixed
- **Disabled MCP servers no longer leak into `.mcp.json`**. This version bundles CLI 1.4.216. When an MCP server is left unchecked (for example Jira), it is no longer written to the workspace `.mcp.json`, so Claude and the other providers no longer load it. Disabled servers and their credentials are kept in the owner-only `.autodev/mcp-disabled.json` and come back when the server is re-enabled. Older `enabled:false` rows already in `.mcp.json` are moved out on the next sync.

## [1.0.373] — 2026-10-29

### Added
- **Grok ACP — new selectable provider** — bundles CLI 1.4.197. `grok-acp` is a sibling of `grok-cli`/`grok-tui` that always drives grok's **persistent ACP session** (the long-lived `grok agent stdio` process) rather than per-turn spawns or the tmux TUI. It now appears in both the primary provider and fallback provider pickers, carries the same install/sign-in onboarding (`npm install -g @vibe-kit/grok-cli` → `grok`) as the other grok entries, and is driven by the CLI with `-p grok-acp`.

## [1.0.372] — 2026-10-27

### Added
- **SyntheticMem — optional permanent agent memory (remote MCP)** — bundles CLI 1.4.196. The MCP servers panel now has a "Hosted memory" section to wire [SyntheticMem](https://syntheticmem.com) (permanent, provenance-aware memory + semantic recall) into an agent with one toggle: paste an `agt_` key or click **Get a free 24h demo key** (no signup), plus a link to register for a permanent key. Enabling routes through the CLI catalog seam (`remoteServerSpec` + `saveProjectUserMcp` + sync) exactly like the other servers — it writes the correct remote `http` config and propagates it to every provider (Claude/VS Code/opencode/Copilot/Grok). The agent key is password-masked and never logged.

## [1.0.371] — 2026-09-27

### Fixed
- **Long, actively-working agent turns are no longer cancelled too early** — bundles CLI 1.4.195. The persistent-ACP per-turn watchdog (grok/opencode) was a TOTAL-runtime cap (default 20min): a legitimately long turn that was *actively working* — e.g. a QA pass firing dozens of `search_replace`/`read_file` tool calls — got cancelled the moment it crossed the cap ("timing out too early, the agent is working"), churning `Provider turn failed — retry N/10` plus a needless leader reconnect. The watchdog is now **activity-based (an idle timeout)**: it is reset on *any* agent activity in the turn (tool calls, tool updates, message/thought chunks, plan updates), so a turn that keeps making progress runs as long as it needs. It only fires after a full window of **total silence** — a genuine stall (e.g. grok's `waiting_for_model` hang) — and then still cancels + reconnects with durable-steer survival intact. The idle window is env-tunable (`AUTODEV_ACP_IDLE_MS`; legacy `AUTODEV_ACP_MAX_RUN_MS`/`GROK_MAX_RUN_MS` are honored as the idle window for back-compat), default 15 min of silence; an optional absolute ceiling (`AUTODEV_ACP_ABS_MAX_MS`) is off by default. The log now says it was idle/stalled (no activity for Ns), not "exceeded runtime".
- **grok leader (always-open) startup is more robust and fails cleanly on Windows** — bundles CLI 1.4.195. When the always-open leader's socket didn't appear in time (observed on Windows, where grok 1.0.41 exposes only a Unix-socket `--leader-socket` with no TCP alternative), the loop logged `socket never appeared — falling back` and then re-spawned a leader *every turn* (retry-churn). Startup now waits longer for the socket (30s, env-tunable via `AUTODEV_GROK_LEADER_SOCKET_MS` / `AUTODEV_GROK_LEADER_KEEPALIVE_MS`), logs *why* it failed (socket path, whether the leader is still alive, its stderr tail), and — on failure — caches leader-unavailable for the rest of the run so it falls back **once**, quietly, to the non-leader ACP path (which still restores context via a quiet session/load) with no thrash. The Linux leader path is unchanged.

## [1.0.368] — 2026-09-27

### Fixed
- **A mid-run steer now survives a restart (at-least-once delivery)** — bundles CLI 1.4.192. A steer sent to a live persistent-ACP agent (grok/opencode) — e.g. "make me an html file" — used to be marked delivered the moment it was handed to the process; if the session restarted before that steered turn actually ran, the steer was silently lost (the office had stopped re-delivering it). Steers are now journaled to a durable queue (`.autodev/pending-steers.jsonl`, separate from TODO.md which grok rewrites mid-turn) BEFORE they're acked, the server ack + de-queue fire only after the steered turn COMPLETES (not on hand-off), and on (re)start the loop drains the queue — re-delivering each steer to the live session (spawning + restoring it when needed) and removing it only on completion. Dedup is by delivery id, so a reconnect-replay or an already-completed steer is a no-op; an interrupted steer stays queued and is re-delivered. Applies to grok-cli/grok-tui and opencode via the shared AcpSession steer path.

## [1.0.366] — 2026-09-27

### Fixed
- **A grok "Not signed in" token expiry is now a re-authentication signal, not an infinite retry loop** — bundles CLI 1.4.190. When grok's token expires the CLI captured grok's real reason ("Not signed in. To authenticate without a browser, run: `grok login --device-code`", or "set `XAI_API_KEY`"), but treated it as a generic retryable error → `retry 1/10 … 10/10`, burning turns and tokens on a state that can never self-resolve. A new precise classifier recognizes grok's headless/ACP not-signed-in surface across every failure path (persistent ACP startup, ACP mid-turn, the `--continue` headless fast-fail), emits the same `reauth_required` signal the app already surfaces (provider-tagged, written to `.autodev/hooks-events.jsonl`), and HALTS the loop into the needs-auth pause instead of retrying — mirroring how Claude re-auth already halts. A restored login resumes normally on the next turn. Live-verified on grok 1.0.41 (headless and ACP). The classifier is precise: a 404 session-not-found or ordinary prose mentioning auth/401 does NOT trip it.

## [1.0.362] — 2026-09-26

### Fixed
- **Resuming agents stop re-reading their whole identity/profile every turn** — bundles CLI 1.4.186. A resuming provider (grok-cli/grok-tui always; others when resumeSession is on) already carries its `SOUL.md` identity and `.autodev/PROGRAM.md` protocol forward in the live conversation, but the standing profile pillars ("Read SOUL.md before every message") made the agent open every turn by redundantly re-reading them — wasting the turn's opening and making resume look like a no-op ("seems session is not resuming, it always reads its profile"). On a resumed turn (past turn 1) the message now carries a per-turn `<system-reminder>` that overrides the standing re-read ("You are CONTINUING your existing session … do NOT re-read them; continue directly"). It is gated so it never fights the other reminders: turn 1 still gets the first-turn identity-load reminder, and a live `SOUL.md` edit still wins (re-read). Purely additive — stateless providers and one-shot sends are unchanged.
- **`.autodev/PROGRAM.md` no longer gets deleted on Windows** — bundles CLI 1.4.186. The legacy-index cleanup deleted `PROGRAM.md` on a case-insensitive filesystem: `program.md` IS `PROGRAM.md` there, but `fs.realpathSync` echoes back the requested case so the realpath guard missed the collision and removed the live index. The cleanup now skips any legacy candidate that resolves to `PROGRAM.md` case-insensitively, `rebuildProfile` re-asserts a present + non-empty `PROGRAM.md` as its last action, and a failed dispatch-time rebuild logs a clear line instead of swallowing silently.

## [1.0.361] — 2026-09-26

### Fixed
- **grok resume waits much longer under a many-agents-at-once launch** — bundles CLI 1.4.185. When you start ~17 grok agents at once, grok serializes on its shared session index and a headless `--resume` can legitimately take minutes to produce its first output. The previous single ~180s grace window was too impatient and tripped a false stateless fallback. The resume hang-probe is now exponential and multi-round: after the first 90s window it grants up to 15 further windows (growing 8s ×2, capped at 22s → ~6.7min of total patience), but each extension is **gated on real progress** — grok must have written NEW session events during that window. A silent window with no first token still falls back immediately, so a genuinely hung resume is abandoned fast while a slow-but-alive one is waited out. The office log now shows honest progress (`--resume still loading after Ns (round K/15, grok is writing session events) — waiting up to ~Ms more`) instead of a scary stall. The run watchdog default is raised 10min → 20min so a slow load still leaves ≥13min of real work budget. All thresholds are env-overridable (`AUTODEV_GROK_RESUME_MAX_EXTENSIONS`, `AUTODEV_GROK_RESUME_EXT_BASE_MS`, `AUTODEV_GROK_RESUME_EXT_CAP_MS`, `AUTODEV_GROK_MAX_RUN_MS`).

## [1.0.359] — 2026-09-26

### Fixed
- **Unfinished tasks are never falsely marked DONE anymore** — bundles CLI 1.4.183. When a provider (observed live on a Windows grok-cli office loop) crashed / hit a StopFailure and exited leaving a task `[~]` in-progress, the loop's stranded sweep called `markDone()` on it — reporting a half-done task as SUCCESS (false-green). On a locked/unwritable `TODO.md` (Windows file lock) that write failed silently, the task stayed `[~]`, and the branch re-picked it instantly → the `✅ Auto-marked 1 stranded [~] task as done` line flooded ~40×/second. The stranded reconciliation is now truthful: a stranded task is **never** marked done — it is reset to pending and re-attempted a bounded number of times (`maxStrandRetries`, default 3), then flagged **blocked / needs-attention** (reported the same way a provider hard-failure is). The strand counter and the blocked promotion advance purely in-memory *before* and *independently of* any `TODO.md` write, so a permanently locked file can no longer flood — a task is reconciled at most MAX+1 times total — and the branch waits out the normal loop interval instead of hot-looping. Correctness over efficiency: a task the agent genuinely finished but forgot to mark gets safely re-done, rather than a crashed task being falsely completed.

## [1.0.358] — 2026-09-25

### Fixed
- **grok agents no longer fail every resumed turn in an infinite retry loop** — bundles CLI 1.4.182. After 1.4.181 forced grok to RESUME its session, every resumed turn failed instantly (~1s) and looped forever at `retry 1/10`. The headless session-log tailer seeded/tailed the *newest-by-mtime* grok session dir, but the resumed session is not always the newest on disk (a later stateless-fallback turn mints a newer, unrelated dir); the tailer then read the resumed session from offset 0 and surfaced a PRIOR turn's errored `turn_ended` as this turn's result. The tailer now seeds and tails the KNOWN session dir (`grokSessionDirFor`) for resume and new-persistent launches, so a newer unrelated dir can never divert it. Two further guards: a `turn_ended` is only honored once this turn has demonstrably started in the tailed window (never a stale backlog record), and a resume that errors before producing any output is marked non-resumable and falls back to a fresh stateless relaunch instead of re-resuming the same broken session forever.

## [1.0.350] — 2026-09-25

### Fixed
- **A logged-out grok agent now asks for re-login instead of silently failing every turn** — bundles CLI 1.4.173. When grok's credential file (`~/.grok/auth.json`) goes missing its silent token refresh fails (`Failed(ManualLogin)`) and the turn dies with grok's native "Turn failed: Grok stopped before this turn finished" banner. The grok provider previously detected only the interactive OAuth login gate, so this slipped through as a false idle (a completed-looking turn that lost the task) or a generic session-exit — never the 🔑 needs-auth state. grok auth failures (missing/empty auth.json, `Failed(ManualLogin)`, a failed silent refresh, or a login gate) are now classified as `reauth_required` on BOTH the task-loop and operate paths: the loop pauses for re-login and the office/app show the 🔑 needs-auth state (the reauth sentinel + `Failed(ManualLogin)` are now matched by the auth detector, which they were not before). Auth failures are NEVER retried in a tight loop — a missing token can only be fixed by re-login.
- **Transient grok turn failures now retry instead of vanishing** — grok's turn-failure banner WITH credentials still present is classified as a transient `turn-failed` hard-failure and retried with exponential backoff (the 1.0.349 mechanic), up to `maxProviderRetries` (default 10), instead of being misread as a clean idle. Reauth and transient-retry stay distinct.

## [1.0.349] — 2026-09-24

### Added
- **Transient provider failures are retried instead of lost** — bundles CLI 1.4.172. A provider hard-failure (token blip, timeout, watchdog no-output, "provider stopped/timed out", crash, session-error) on a task now retries the SAME task up to 10 times with exponential backoff (2s → 4s → … → 64s → 120s cap, ±15% jitter) before the task is finally reported failed/blocked. During retries the task stays in-progress and claimable and the office reads "working" (a soft `retrying (N/10)` progress note), so a brief grok/claude auth or timeout blip no longer strands the task until a human re-assigns it. `reauth_required` is excluded — genuine auth-expiry keeps its own pause/resume + re-auth path. Configurable via `maxProviderRetries` (default 10).

## [1.0.348] — 2026-09-24

### Fixed
- **A missing `PROGRAM.md` no longer fails a task** — bundles CLI 1.4.171. `writeCombinedFile` now reads `.autodev/PROGRAM.md` defensively (never throws when the file is absent) and `rebuildProfile` assembles the profile body in a try/catch so a throw can't prevent the `PROGRAM.md` write. Fixes office grok agents failing tasks with `ENOENT … open '.autodev\PROGRAM.md'`.

## [1.0.346] — 2026-09-24

### Fixed
- **grok can start on Windows again** — bundles CLI 1.4.168, which TOML-escapes the double-quoted `[folders."<path>"]` key in `~/.grok/trusted_folders.toml`. A raw Windows path (`C:\Users\…`) previously injected invalid TOML escapes (`\U`,`\u`,`\a`,`\.`), making grok's whole trust store unparseable so `grok --always-approve` fell back to the interactive trust prompt. The CLI now also repairs a store already corrupted by the old bug (re-escaping every folders key, preserving `trusted`/`decided_at`, backing up the broken original).

## [1.0.343] — 2026-09-15

### Added
- **Master `autodev` Agent Skill bundled** (from CLI 1.4.163) — a single keyword-triggered skill (`media/skills/autodev/SKILL.md`) that routes agents to the on-disk `.autodev/profile/*` protocol files on demand; supplements the always-loaded PROGRAM.md. `copy-cli-media` now syncs `media/skills/` from the sibling CLI (additive) alongside `media/profile/`.
- **Keyword metadata on every profile pillar** — each of the 38 pillars now carries an `<!-- autodev-keywords: … -->` trigger line, re-synced to the bundled media.

## [1.0.337] — 2026-09-10

### Changed
- **Bundled agent-profile media refreshed to CLI 1.4.158** — anti-stall pillars, workflow reinforcement, and the new top-of-file `> **Digest:**` summary lines now ship to VS Code users (all 35 profile sections re-synced from the sibling CLI).

## [1.0.319] — 2026-09-03

### Fixed
- **Windows: existing Claude Code install is now detected.** The Step-0 provider-readiness probe was Unix-only — it ran `${SHELL:-bash} -lc "command -v claude"`, which on Windows has no `$SHELL`, no POSIX `command -v`, and looked for a bare `claude` rather than `claude.exe`/`claude.cmd`. A perfectly-installed user (`C:\Users\user\.local\bin\claude.exe`) was reported "not installed" and kept getting the install-Claude banner. Detection now resolves the executable on disk first (cross-platform: `.exe`/`.cmd`/`.bat` + `PATHEXT`, `~/.local/bin` / `%APPDATA%\npm` / `%LOCALAPPDATA%`, PATH split on `;`), then falls back to `where` on Windows / login-shell `command -v` on Unix. Unix detection is unchanged. New pure `detectBinPath()` helper (`src/binDetect.ts`) with unit tests.

## [1.0.308] — 2026-06-18

### Added
- **Copilot CLI sessions are now portable.** Export captures each `~/.copilot/session-state/<uuid>/` folder bound to the workspace (matched via `workspace.yaml` `cwd:`); restore copies it into the destination's Copilot store and rewrites `cwd:` to the new path. Resume with `--resume=<uuid>` after a move.
- **Honest, per-provider manifest.** `manifest/session-ids.json` now records every provider family with a `portability` tag (`full` / `partial` / `none`), a human-readable `note`, discovered session IDs, connected IDs, and whether real traces were captured.
- **All seven providers covered.** Backup now reasons about `claude-cli`, `claude-tui`, `copilot-cli`, `copilot-sdk`, `opencode-cli`, `opencode-sdk`, and `grok-tui`.

### Changed
- **Restore relies on the restored `.autodev/session-state.json`.** Connected session IDs travel verbatim with the workspace state instead of a separate merge step, so resume "just works" in the destination folder.
- Export and import surface which providers had traces captured/restored in their completion notifications.

### Notes on portability (verified against on-disk stores)
- **Claude** (`claude-cli` / `claude-tui`) — **full**: JSONL traces in `~/.claude/projects/<encoded>` are re-encoded for the destination path.
- **Copilot CLI** — **full**: `session-state/<uuid>/` copied with `cwd:` rewrite (the SQLite `session-store.db` index is not modified).
- **OpenCode** (`opencode-cli` / `opencode-sdk`) — **none**: sessions live in a shared SQLite `opencode.db`; IDs are recorded for reference but not exported per-session.
- **Copilot SDK** — **none**: in-memory sessions only.
- **Grok TUI** — **none**: keeps no session store.

## [1.0.307] — 2026-06-18

### Added
- **Agent backup import / restore** — new `/import` slash command and `AutoDev: Import Agent Backup (.zip)` command (toolbar `$(cloud-download)` icon). Pick a backup ZIP and a destination folder; the agent is restored and wired up to run there:
  - Workspace state (`.autodev/`, `media/profile/`, `media/skills/`) and root agent docs are extracted into the destination folder
  - Claude session traces are restored into the destination's `~/.claude/projects/<encoded>` dir (recomputed for the new path) so resume works after a move
  - OpenCode session traces are restored into the host session store
  - Connected session IDs from the manifest are merged into the destination `session-state.json`
  - Zip-slip guarded extraction

### Changed
- **Refactored the agent backup feature for SOLID/DRY.** Replaced the monolithic `agentExport.ts` with a cohesive `src/agentBackup/` module:
  - `archive.ts` — `Archive` interface + `AdmZipArchive` (Dependency Inversion; export/import no longer touch `adm-zip` directly)
  - `layout.ts` — single source of truth for what is backed up (workspace dirs, root docs, archive paths, session-store discovery)
  - `manifest.ts` — session manifest read/write
  - `sessionProviders.ts` — `SessionBackupProvider` strategy per provider (Open/Closed)
  - `export.ts` / `import.ts` — slim orchestrators sharing the same layout

## [1.0.306] — 2026-06-18

### Added
- **Session selector dropdown** in the Tasks tab. Lists existing sessions for the active provider and lets you pick one to resume or start a new one:
  - `claude-cli` — enumerates local `.jsonl` session traces for the workspace (newest first, with date + short ID + optional custom name)
  - `opencode-cli` — enumerates sessions via `opencode session list --format json`, filtered by workspace, refreshed live
  - `copilot-cli` / `copilot-sdk` / `opencode-sdk` — shows the currently connected session
- **Agent backup export** — new `/export` slash command and `AutoDev: Export Agent Backup (.zip)` command (toolbar `$(archive)` icon). Bundles agent traces, memory, and protocol files into a single ZIP:
  - Workspace `.autodev/`, `media/profile/`, `media/skills/`
  - Root agent docs (`AGENTS.md`, `CLAUDE.md`, `SOUL.md`, `JOURNAL.md`, `CONTRACTS.md`, `TODO.md`, `DONE.md`, `TASKS.md`, `LESSONS.md`, `NOTES.md`, `SCRATCHPAD.md`)
  - Claude `.jsonl` session traces + matching `agent-*` sidecars
  - OpenCode session directories/files for the connected sessions
  - A `manifest/session-ids.json` recording connected + discovered session IDs across all providers
  - Uses the `adm-zip` library (no hand-rolled ZIP encoding)

### Changed
- All `file://` references in generated agent files (`AGENT_PROFILE.md`, `MESSAGE.md`, profile builder) now use **relative paths** (`file://./…`) instead of absolute paths, so an agent folder stays valid after being moved or exported.

### Fixed
- OpenCode agent showed as **idle** in Pixel Office while actually working. When the loop latches onto an already-running task (e.g. after an extension restart mid-task), it now emits a `task_start` event so the agent flips from idle back to active.

## [1.0.2] — 2026-04-05

### Added
- OpenCode session ID capture via `opencode session list` (no dummy prompt needed)
- Project-local MCP server config written to `.claude/settings.local.json`, `.vscode/mcp.json`, `opencode.json`, and `.mcp.json` on activation
- Memory MCP server (`@modelcontextprotocol/server-memory`) with project-relative storage at `.autodev/MEMORY.md`
- Sequential-thinking MCP server (`@modelcontextprotocol/server-sequential-thinking`)
- Settings UI now syncs immediately when `.vscode/autodev.json` is edited externally
- `resumeSession` flag preserved correctly on settings save
- Profile dropdown in Settings tab with built-in profiles and custom path fallback

### Changed
- Removed Claude UI and Copilot UI providers — CLI-only mode
- MCP server config is now project-local only; global CLI config files are no longer modified
- OpenCode `run` command uses a local `$autodev_msg` variable to safely pass multi-file content as a single argument on Windows
- Default provider changed from `claude` to `claude-cli`

### Fixed
- Settings save did not call `_push()` so the webview showed stale data after saving
- Path comparison in OpenCode session list is now case-insensitive on Windows

## [1.0.0] — 2026-04-01

### Added
- Initial release
- Autonomous task loop: reads `TODO.md`, dispatches to Claude CLI, Copilot CLI, or OpenCode
- Sidebar panel with Tasks and Settings tabs
- Session resume for all CLI providers
- Discord bot integration (receive tasks, post updates)
- A2A webhook server polling and posting
- MCP server auto-sync (Playwright)
- Split prompt files: `.autodev/AGENT_PROFILE.md` + `.autodev/MESSAGE.md`
- Built-in agent profiles with frontmatter (`title`, `description`, `noCommit`)
- Rate-limit detection and auto-resume
- Task timeout and check-in reminders
