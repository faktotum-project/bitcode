# Changelog

## [1.0.0] - Unreleased

### Safety

- Tools declare an effect: `read`, `local-write`, `node-state` or
  `value-moving`. Approval prompts, `/plan` and `--read-only` decide from it.
  Lightning invoice creation is `node-state`, so read-only runs no longer
  offer it.
- A run without an approval handler denies every tool that is not `read`.
- `bitcoin_rpc` accepts only read-only Bitcoin Core methods.
- `wallet_create` no longer accepts a recovery phrase or `force`, and never
  returns the phrase. `bitcode wallet import` restores a wallet from a phrase
  typed in the terminal.
- Shell commands run by the agent no longer inherit provider keys, tokens or
  passwords from the environment. `shell.envPassthrough` keeps the names a
  command needs.
- Tool results are redacted for private keys, recovery phrases, API
  credentials, URL passwords, Cashu bearer tokens (`cashuA`/`cashuB`) and Cashu
  proof secrets before the model, hooks or saved sessions see them.
- Desktop's local-only mode counts a model as local only when its endpoint is
  on this machine; a `local: true` label alone is not enough.
- CLI `@path` mentions (`src/mentions.mjs`) enforce workspace path confinement
  via `src/project.mjs` and skip denied secret directories/files.
- Both CLI `/undo` (`src/checkpoint.mjs`) and Desktop timeline reverts exclude
  `.bitcode`, `finance/{state.json,audit.jsonl,lock}`, secret directories and
  `BITCODE_HOME`.

### Finance (test networks only)

- Unified rail-agnostic finance engine (`src/finance/engine.mjs`) covering
  Bitcoin on-chain, Lightning (BOLT11), Cashu (verified test mints) and RGB
  (verified test nodes via `kaleido-mcp` with exact `BigInt` base-unit
  conversion in bitcode code).
- `wallet_send`, `ln_invoice_pay`, `cashu_send`, `cashu_melt` and RGB
  `send_asset` only prepare approval-bound proposals. A person executes them
  with `bitcode finance execute <id>` or from the Desktop review card, which
  renders the same canonical fields.
- `--allow-payments` was removed; one-shot runs can prepare proposals but never
  approve value-moving tools.
- Finance state changes use atomic JSON writes, a cross-process lock, and a
  durable `fsync` audit log (`finance/audit.jsonl`), proven by multi-process
  race tests for Bitcoin/Lightning and Cashu.
- BOLT11 amounts decode as exact millisatoshi.

### Agent loop and model capabilities

- Automatic context compaction in `src/agent.mjs`: persists full session via
  `onCheckpoint` before compacting, preserves tool call/result pairs, and
  enforces `localOnly` without cloud fallback.
- Anthropic prompt caching (`cache_control: { type: "ephemeral" }`) on system
  prompts, tool definitions and conversation breakpoints, with normalized
  cached read/write token metrics across Anthropic, OpenAI Chat and Responses
  displayed in `work-meter.mjs`, CLI status and Desktop.
- Model capability registry (`src/model-catalog.mjs`) with context window,
  tools, vision, reasoning and caching metadata wired into `/models`,
  `bitcode doctor`, auto-compaction and CLI image checks.
- CLI image input (`@image.png` mentions + clipboard image paste helper)
  serialized across Anthropic, OpenAI Chat and Responses.
- Guarded opt-in `web_search` tool (`effect: "read"`), strictly excluded in
  `--finance` and `localOnly` sessions.
- Deterministic small-model loop guard (`maxRepeatedToolCalls`) detecting
  consecutive identical calls and 2-step alternating cycles cleanly.
- Repeatable local-model evaluation suite (`npm run eval:local`) for QVAC,
  Ollama and LM Studio (plus `--mock` offline mode) and hardware-tier model
  recommendations in `doctor` and `/models`.

### CLI, Desktop and development

- CLI and Desktop share one version (`npm run check:version` fails on drift).
- `npm run typecheck` (`tsc -p tsconfig.json`) and `npm run test:coverage`
  (enforced per-group thresholds) run in `npm run check` and CI.
- Modularized `src/cli.mjs` into `src/commands/*.mjs`, `desktop/core/controller.mjs`
  into `desktop/core/controller/*.mjs`, and `src/tui/app.mjs` into modular TUI
  helpers; unified CLI and Desktop worker file tools in `src/file-tools.mjs`
  with a shared parity suite and a 600-line module ceiling test.
- Added owner-only (`0600`) Desktop Unix attach socket (`bitcode attach`),
  keeping slash commands and all human/financial RPCs blocked over attach.
- Extended Linux packaging and CI to `.deb`, `.rpm` and `AppImage` on `amd64`
  and `arm64`, and added verified release update checking (`desktop/core/updater.mjs`)
  requiring valid cryptographic signature over `SHA256SUMS` and matching digest
  with `autoInstall: false`.

## Desktop 0.3.0 · CLI 0.4.0 — 2026-10-30

### Personal Bitcoin node

- Shared CLI and Desktop installer for Bitcoin Core 31.1: Mainnet full or
  pruned, Signet and Testnet4; separately pinned experimental Mutinynet builds.
- Core archives require matching hashes and at least three distinct valid
  signatures from the bundled Guix builder keys before extraction.
- Optional local explorer with electrs, mempool backend/frontend, a loopback
  API/WebSocket proxy and the bitcode theme.
- Discover, connect to and adopt existing installations; install, resume,
  start, stop, restart, update along reviewed paths, diagnose and remove
  managed services while retaining data. Adopted detach retains original units.
- Separate Core, indexer and explorer readiness checks; live Signet challenge
  verification and stale operation recovery.
- Explicit node selection connects bitcode's Bitcoin tools to local RPC and,
  when installed, the local explorer. RPC and P2P ports can be selected to run
  an additional Core instance alongside an existing node.
- Node agent tools and the bundled `bitcoin-fullnode` skill; privileged actions
  require system authentication through a fixed-operation administrative helper.
- Real-host checks cover Signet installation, Mainnet adoption and lifecycle,
  experimental Mutinynet builds and service startup after reboot. Detailed
  release gates and their current evidence: [release 0.3.0](docs/releases/0.3.0.md).

### Desktop

- Read-only Plan mode works in the selected project directory; saved plans live
  in that project's `.bitcode/plans` directory.
- The cloud model picker displays the complete provider catalog and respects
  vendor-prefix visibility settings.
- Bitcoin → RGB tells a locked, wallet-less, unlocking or stopped node apart
  from a connection error, explains it and offers the next step (unlock,
  create the wallet, start the Docker node) in an app terminal where you type
  the password yourself. It lists every kaleido node in `~/.kaleido` and
  checks again by itself until the node is ready.
- English is the default language for new installs; Italian stays available
  in Settings. Tray, dialogs and notifications follow the app language; the
  fix prompt, the phone (LAN) page and the `/sats` observer are in English.
  The CLI follows: English unless `BITCODE_LANG=it` or the saved `lang`
  setting (`/settings` → Language).
- The sidebar leads with chats; Stats, Archive, Issues, Remote access,
  Scheduled tasks and Integrations fold under **More**.
- One labeled **Panel** toggle replaces seven glyph buttons; timeline, keep
  and export move to the chat's **…** menu; clicking a Sat in the top bar
  lets you use it in the chat or read about it.
- Composer: a **+** menu (attachments, goal, dictation, model comparison), a
  **Build / Plan** toggle (`Shift+Tab`) in the terminal's mode colors, and
  agent and permission chips instead of drop-downs.
- Tool calls carry the dot of the Sat whose role they serve, with short
  names (read, edit, shell…).
- A first-run checklist covers model, project folder and sandbox.
- The worker runs the CLI's file tools (`read_file` ranges, `edit_file`
  with `edits[]`, `grep`, `glob`) behind the same desktop boundary: checked
  paths, denied paths filtered from search results, writes through the
  controller's lease and approval. `bash` stays sandbox-specific.
- The renderer is split into one module per area; no behavior change.


### CLI

- Full-screen terminal interface: home screen, conversation with Markdown,
  prompt fixed at the bottom with multi-line editing, status bar and a sidebar
  with Sats, context, plan, modified files and MCP servers. `BITCODE_UI=line`
  keeps the line REPL, which pipes and colorless terminals still use.
- Every tool call carries the dot of the Sat whose role it serves (Node,
  Script, Hash, Merkle); consecutive reads collapse to one line and edits show
  a colored diff.
- `Tab` switches BUILD and PLAN; `Esc Esc` interrupts; `Ctrl+P` palette,
  `Ctrl+L` sessions, `Ctrl+B` sidebar, `Ctrl+O` expand; `@` mentions files.
- Approval cards with `y`/`a`/`n`; "always" lasts for the session and never
  applies to payments.
- `/models` picks a provider, then one of the models it reports live;
  `/settings` changes model, profile, permissions, Sat and API keys with the
  arrow keys.
- Copy by dragging, paste with `Ctrl+V`, a right-click Copy/Paste menu, and
  pasted API keys masked as dots.
- `/help` grouped by task; `/status`, `/skills`, `/mcp`, `/commands` and
  `/sat info` print readable text instead of JSON.
- Terminal colors follow a dark background unless `BITCODE_THEME=light` or
  `COLORFGBG` says otherwise.
- MCP stdio server logs go through bitcode instead of writing over the screen.

### Runtime

- Token usage is published on the event bus (`model.usage`).
- Run states from the runtime reducer resolve to the same Sat visual states.

### Brand

- One brand source in `brand/`: tokens generate the site, desktop, `/sats` and
  CLI colors; official logo files, design system page, Sats profiles and the
  social kit. The pixel "b" replaces the lightning bolt in `/sats` and in the
  demo videos.
- The name is always lowercase: **bitcode**. The desktop product name follows,
  so new `.deb` installs go to `/opt/bitcode` instead of `/opt/Bitcode`;
  `bitcode desktop` still finds an existing 0.2 install. Launchers no longer
  name the install directory: the menu entry, autostart and `bitcode desktop`
  start `/usr/bin/bitcode-desktop`, the `/usr/bin/bitcode` wrapper resolves
  its own path, and `/opt/Bitcode` links to the new directory so menus and
  pinned launchers cached from 0.2 still start the app.
- Site: `favicon.ico`, touch icon, 192/512 px icons and a web manifest.

### Repository

- The npm package has no `postinstall`: installing it no longer compiles the
  Cashu binaries with Rust or downloads Wavelength. Run `npm run build:cdk`
  and `npm run build:wavelength` when you need them; `bitcode doctor` reports
  whether they are present.
- Runtime Markdown moved to `content/` (agents, commands, Sats); the website
  lives in `site/` and Vercel serves `site/public/`; completed plans are in
  `docs/archive/`.

## CLI 0.3.0 · Desktop 0.2.0 — 2026-10-19

### Desktop (Linux)

- The `.deb` installs the terminal CLI as `/usr/bin/bitcode`, running on the
  Node.js runtime bundled with the app; an existing `/usr/bin/bitcode` from
  another installation is left untouched.
- Package scripts remove links and the AppArmor profile only on a real
  removal, not on upgrade, and refresh the hicolor icon cache.
- Icons for every hicolor size from 16 to 512 px; desktop entry with
  `StartupNotify` and search keywords.
- Start at login (XDG autostart) from Settings → System, starting hidden in
  the tray (`--hidden`).
- Window size, position and maximized state are restored when still on a
  display.
- A crashed window reloads by itself twice in a row, then asks before trying
  again.
- System suspension is blocked only while an agent run is active.
- Tray: a click shows or hides the window; pending requests are listed and
  open the Activity view (approval always happens in the window).
- Clicking a notification opens the related chat or the Activity view.
- `SIGTERM`, `SIGINT` and `SIGHUP` stop workers and terminals before exit.

### CLI

- `bitcode desktop` opens the installed desktop app.
- Full-auto checks that Bubblewrap can actually create its namespaces instead
  of only finding the binary; `bitcode doctor` reports the result, with a hint
  when AppArmor restricts unprivileged user namespaces.
