# bitcode — full reference

A terminal coding and Bitcoin agent, written in Node.js ESM. This reference
covers CLI 0.4 and Desktop 0.3; see [CHANGELOG.md](../CHANGELOG.md) for what
changed in each version.

## Install and run

Requires Node.js **22 or newer** and Bash for the POSIX shell tools.
There is no JavaScript build step. Dependencies include the MCP client, AJV
and the existing Bitcoin cryptography libraries.

```bash
npm ci --ignore-scripts
node bitcode.mjs --help
node bitcode.mjs doctor
node bitcode.mjs -m ollama/gpt-oss:20b
node bitcode.mjs -m openai/gpt-6-astra -p "inspect this repository"
```

`--ignore-scripts` installs the coding agent without compiling/downloading the
optional wallet binaries. Build them when needed:

```bash
npm run build:cdk          # Rust toolchain + deps/cdk submodule required
npm run build:wavelength   # downloads the pinned waved/wavecli release
```

Installing the package never runs them: it has no install-time build step,
so `npm install -g` works without Rust or network access beyond the registry.
`npm link --ignore-scripts` exposes the global `bitcode` command.

Run `bitcode login` to choose a provider, or `bitcode login openai` (also
`node bitcode.mjs login openai`) to configure one directly. Enter the API key
at the masked prompt; it is saved in `~/.bitcode/config.json` with owner-only
permissions (0600 on POSIX). This configures API-key authentication, not browser
OAuth or a subscription login, and does not validate the key over the network.
Environment variables take precedence over saved keys. Login preserves the
selected model; use `-m <provider>/<model>` or `/model` to switch.
`/login [provider]` and `/provider add <name>` are also available interactively.
Ollama and LM Studio need no login; `/models` lists the models installed on your machine.
State lives in `~/.bitcode`; set `BITCODE_HOME` to use a separate directory.
`--cwd <path>` changes the project before loading instructions and extensions.

## CLI and interactive commands

```bash
bitcode -p "fix the failing test"       # one-shot, ordinary mutations approved
bitcode --read-only -p "review code"    # read-only tool catalog
bitcode --profile code -p "fix the failing test"
bitcode --profile bitcoin -p "check signet fees"
bitcode --permission auto-edit
bitcode --json -p "inspect README.md"   # machine-readable answer/usage/events
bitcode --max-steps 10 -p "inspect src"
bitcode --continue -p "continue the task"
bitcode --resume <session-id>
bitcode --sats                        # local animated subagent observer
bitcode --no-session                  # disable automatic transcript saving
bitcode models
bitcode login
bitcode login anthropic
bitcode tools --json
bitcode commands
bitcode skills
bitcode mcp
bitcode provider list
bitcode provider health
bitcode session list --json
bitcode doctor --json
```

`--json` one-shot results contain `status`, `answer` (or `error`), `session_id`,
`usage` and tool `events`. Exit status is 0 on a final answer, 1 on failure,
and 2 when a runtime budget stops the task. JSON catalogs are also supported
by `tools`, `commands`, `skills`, `models`, `mcp`, `doctor`, `provider list`
and `session list`.

## Financial proposals (test networks only)

The protected proposal path supports two rails, both on test networks only:

- **Bitcoin on-chain**: signet, testnet and testnet4, through an explicitly
  configured local Esplora-compatible HTTP endpoint in `bitcoin.esploraUrl`.
  Mainnet, remote indexers and implicit public endpoints are refused. For
  example, set `bitcoin.esploraUrl` to the actual endpoint in
  `~/.bitcode/config.json`; `http://127.0.0.1:3000/api` is only an example.
- **Lightning**: the LND node in `config.lightning`, when its `getinfo`
  reports a test network (signet, which includes Mutinynet, testnet or
  regtest). Paying needs a macaroon that can send payments.

Keep `BITCODE_HOME` outside the project so `/undo` cannot restore payment
state. The local wallet, indexer and node must already be ready.

Set the four limits explicitly, all in satoshis. One policy covers both rails.
The policy command requires an interactive terminal and typed confirmation.
The daily window is UTC, and fees count toward the daily limit and reserve. For
Lightning the approved fee maximum counts, because the real fee is only known
after the payment. The reserve is checked per rail: the on-chain wallet balance
for Bitcoin, the local channel balance for Lightning. Prepared and uncertain
payments reserve budget until resolved or a policy change invalidates
unexecuted proposals. A wallet UTXO cannot be reserved by two active
proposals, and an invoice cannot have two open proposals.

```bash
bitcode finance policy 20000 50000 1000 40000
bitcode finance prepare <testnet-address> 10000 2
bitcode finance prepare <bolt11-invoice> [max-fee-sats]
bitcode finance status
bitcode finance execute <full-proposal-id>
bitcode finance reconcile <full-proposal-id>
bitcode finance recover <full-proposal-id>   # interrupted execution only
```

`prepare` picks the rail from its first argument. For an invoice it checks the
amount and payment hash with the node itself, refuses invoices without an
amount, for another network or already expired, and never keeps the proposal
open longer than the invoice. Without `max-fee-sats` the fee limit is 1% of
the amount, at least 10 sats and at most the policy's fee limit.

`execute` displays the rail, network, wallet or node, recipient, amount, fee
(or fee limit) and policy version, then requires the full proposal ID typed at
a terminal. The approval is used once: the proposal moves to `executing` under
a lock shared by every bitcode process, after an `approved` event reaches the
audit log. On Bitcoin it signs the stored unsigned PSBT and records the
transaction ID before broadcast. On Lightning it records that the payment
started, then pays with the approved fee limit; a payment the node reports as
failed releases its budget. After an ambiguous error the status becomes
`unknown` and nothing is retried. `reconcile` looks up the transaction ID on
chain, or the payment hash on the node. `recover` marks an interrupted
execution as rejected when nothing irreversible had started, and as unknown
pending reconciliation otherwise. If a crash leaves a stale state lock,
`bitcode finance unlock` requires a terminal and refuses to unlock a live
process. Inspect the resulting state before any new payment.

Proposals and policy live in `BITCODE_HOME/finance/state.json`, written
atomically. Every change is also appended to
`BITCODE_HOME/finance/audit.jsonl`, readable only by its owner. The log is a
record for review; the state file stays the source of truth.

The agent's `wallet_send` and `ln_invoice_pay` tools only prepare proposals
through this path and return the proposal ID. A one-shot run (`-p`) can
prepare a proposal but never approves a tool that moves value;
`--allow-payments` was removed. Desktop shows the same fields in the review
card of its Bitcoin and Lightning tabs.

For local model assistance, run `bitcode --finance -m ollama/<installed-model>
-p "prepare 10000 sats to <testnet-address>"`. This fresh one-shot session has
only `finance_status` and `finance_prepare` tools (plus
`finance_prepare_invoice` when a Lightning node is configured), no plugins,
shell, file, payment execution or model fallback, and saves no transcript. It
rejects non-loopback model endpoints. The model's proposal is **not** human
approval; execute it separately with the terminal command above.

This path does not yet provide OS-isolated signing, private-chain
verification, Cashu, RGB, QVAC or WDK. Cashu, Taproot Assets, CoinJoin and
`btc_broadcast` keep their older per-call approval and do not gain these
guarantees. Use only testnet funds until the remaining boundaries have been
implemented and reviewed.

### Full-screen terminal

On a color terminal `bitcode` opens a full-screen interface: a home screen with
the prompt, then the conversation, a prompt fixed at the bottom, a status bar
(mode, folder:branch, profile, network, permissions) and, from 120 columns, a
sidebar with the Sats, context, plan, modified files and MCP servers. Each tool
call is one line marked by the Sat whose role it serves: Node (blue) Bitcoin
infrastructure, Script (orange) code and shell, Hash (lime) reading and
verification, Merkle (purple) plans and delegation. Three or more successful
reads collapse into one line; edits show a colored diff.

| Key | Action |
| --- | --- |
| `Enter` / `Shift+Enter`, `Alt+Enter`, `\` + `Enter` | Send / new line |
| `Tab` | Switch BUILD and PLAN; in PLAN a request runs `/plan` |
| `/`, `@` | Command menu with argument hints; fuzzy file mention |
| `Esc` `Esc`, `Ctrl+C` | Interrupt the running turn |
| `Ctrl+P`, `Ctrl+L` | Command palette; saved sessions |
| `Ctrl+B`, `Ctrl+O` | Toggle the sidebar; expand or collapse tool output |
| `PgUp`/`PgDn`, mouse wheel | Scroll the conversation |
| Drag, right click, middle click, `Ctrl+V` | Copy the selection; Copy/Paste menu; paste |

Approvals replace the prompt with a card: `y` allow, `a` allow this tool for the
rest of the session, `n` deny. Payments never offer `a`. Pasted API keys are
shown as dots with their length. `/models` (or `/model` alone) lists providers,
then the models each provider reports (its `/models` endpoint, or the local
server), plus the default and configured ones and a free-form id; `/settings`
moves through model, profile, permissions, Sat and API keys with the arrow keys.

`BITCODE_UI=line` keeps the previous line-based REPL, which is also used for
pipes and terminals without color. `BITCODE_MOUSE=0` leaves the mouse to the
terminal. `BITCODE_THEME=light|dark` overrides the background detection.

| Slash command | Behavior |
| --- | --- |
| `/plan <task>` | Investigate with read-only tools and save an implementation plan |
| `/build` | Execute the latest saved plan with the active approval policy |
| `/compact` | Summarize older context; retain the latest two user turns and tool/result pairs |
| `/status` | Show model, context size, reported token usage and current task plan |
| `/profile [code\|bitcoin]` | Inspect or switch the active tool profile; the switch is saved in config |
| `/diff`, `/undo` | Show the latest agent-turn diff or safely restore that complete turn |
| `/model [spec]`, `/models` | Switch model; full screen: pick a provider, then one of its models |
| `/login [provider]` | Choose a provider and save its API key with masked input |
| `/provider add <name>`, `list`, `health` | Set a masked API key, list providers, probe endpoints |
| `/config get [path]`, `/config set <path> <value>` | Read/set configuration, including JSON objects and arrays |
| `/setting`, `/settings` | Provider key status; full screen: arrow-key settings menu |
| `/session list`, `save [label]`, `load <id>`, `export [md\|json]` | Manage conversations |
| `/subagent [persona] <task>` | Delegate a bounded task with inherited permissions and budgets |
| `/tools [filter]` | Inspect tools and approval requirements |
| `/skills`, `/commands`, `/mcp`, `/doctor` | Inspect capabilities and dependencies |
| `/reset` | Start a fresh conversation/session and clear task progress |
| `/exit`, `/quit` | Close the session and managed processes |

Ctrl+C during a model/tool turn cancels supported ongoing operations and stops
further calls. Native HTTP, shell/process, Cashu CLI and MCP requests receive
the cancellation signal. Third-party plugins must honor `context.signal`.

Both interactive and one-shot conversations save atomically, including native
Responses output items. Sessions use owner-only files on POSIX. A session from
a different Bitcoin network is rejected. `/compact` saves a full checkpoint
before summarizing; it calls the selected model and consumes tokens.

## Tools

| Area | Tools |
| --- | --- |
| Files | `read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `glob`, `patch` |
| Shell/processes | `bash`, `exec_command`, `write_stdin`, `list_processes`, `terminate_process` |
| Git | `git_status`, `git_diff`, `git_log` |
| Web | `web_fetch` — bounded HTTP(S) GET for text, JSON and HTML |
| Planning/input | `update_plan`, `read_plan`, `ask_user` |
| Skills/delegation | `list_skills`, `read_skill`, `subagent` |
| MCP | Registered server tools, `mcp_list_resources`, `mcp_read_resource`, `mcp_list_prompts`, `mcp_get_prompt` |
| Bitcoin | Chain/mempool/fee queries, Core RPC, BIP84 wallet and transaction tools |
| Liquid | Read-only fees, mempool, transactions, addresses, blocks and assets |
| Lightning/tapd | Invoice decoding; node, channel, balance, invoice and asset tools when configured |
| Cashu | Wallet, mint quotes, tokens, payment requests and local mint lifecycle |
| Wavelength | Read-only tools discovered from the configured official `wavecli` schema |
| CoinJoin | Existing isolated temporary-wallet lifecycle; no JoinMarket round execution |

`read_file` accepts 1-based `offset`, `limit` and `line_numbers`. `edit_file`
requires a nonempty, unique exact match. `patch` handles a strict single-file
unified diff and rejects incomplete or mismatching hunks before writing.
`grep` accepts a regex and optional filename/path glob; searches skip common
vendor/build folders and large/binary files.

`exec_command` returns a process `session_id`, bounded output, `next_offset`
and status after up to one second. Continue with `write_stdin`; pass the previous
`next_offset` to read incremental output. This uses pipes, **not a PTY**.
Processes belong to the CLI session and are terminated on exit. Use `bash`
for a single command whose completion should be awaited.

`web_fetch` retrieves known URLs; it is not a search engine or browser. A
configured MCP server can provide search/browser capabilities. Binary MCP
image/audio blocks are described in text, not rendered by this CLI.

## Execution and approval policy

The runtime validates tool arguments against JSON Schema using AJV. Read-only
calls run in bounded batches. Mutations are barriers: earlier reads finish
first, mutations run sequentially, and later reads observe the updated state.
Unknown mutation metadata defaults to requiring approval. Mutating tools are
never automatically retried, including payments whose response was lost.

Each tool declares an `effect`: `read` (observes only), `local-write`
(files, processes, local wallet files), `node-state` (creates state on a
node or mint without moving value, such as an invoice or a mint quote) or
`value-moving` (can move funds). Tools that only set `mutating` keep working:
`mutating: false` means `read`, anything else `local-write`, and
`financial: true` means `value-moving`. Every effect other than `read`
goes through the approval handler; a run that has no approval handler (an
embedding that forgets to pass one, for example) denies those calls instead of
running them.

The default `code` profile exposes coding, file, Git, process, workspace,
subagent and configured MCP/plugin tools. It is selected unless the project
has explicit Bitcoin configuration/dependency signals; a README mention alone
does not switch profiles. `bitcoin` adds the wallet, chain, Lightning, Cashu,
Liquid, CoinJoin and Wavelength capabilities.

`permissions.mode` accepts `suggest`, `auto-edit` (default), or `full-auto`.
In `auto-edit`, file writes inside the initial project root are approved, while
shell commands need confirmation unless they are in a narrow read-only grammar
or exactly match `permissions.allow`. `full-auto` runs shell tools in a
Bubblewrap sandbox (project root and `/tmp` writable, network disabled); if it
is unavailable bitcode falls back to `auto-edit`. `--read-only` always wins and
`--yolo` remains an alias for `--permission full-auto`. Built-in financial
tools still require confirmation, and one-shot mode never approves them.
Plugins can mark their tools `financial: true` to use the same gate. This gate
is tool policy, not an OS sandbox: shell commands and trusted plugins can
access the user's machine and must only perform authorized work.

Commands started by `bash` and `exec_command` do not inherit credentials:
every provider's `keyEnv` and any variable whose name contains `API_KEY`,
`TOKEN`, `SECRET`, `PASSWORD`, `PASSPHRASE`, `CREDENTIAL`,
`PRIVATE_KEY`, `MACAROON`, `MNEMONIC` or `SEED` is removed from their
environment. List names a command really needs in `shell.envPassthrough`
(for example `["NPM_TOKEN"]`); provider keys are removed even when listed.
`SSH_AUTH_SOCK` is kept, so Git over SSH keeps working.

Tool results pass through a redaction step before the model, hooks, the
interface or a saved session sees them. It replaces private keys (WIF,
extended `xprv`/`tprv` keys, PEM blocks), runs of twelve or more BIP39 words,
common API credential formats and passwords embedded in URLs with a
`[redacted …]` marker. A file that contains such a value can still be edited
around it, but the agent cannot read the value itself.

Subagents inherit approvals, cancellation, read-only restrictions and a shared
total tool-call budget. They cannot recursively delegate. `/plan` and
`--read-only` expose only tools classified as read-only; plugin/server trust
still matters.

bitcode creates a checkpoint at the first mutation in an interactive turn.
`/diff` compares the current tree to it; `/undo` restores the complete last
turn when no affected file (or Git index) has changed since. Git checkpoints
cover tracked, staged and non-ignored untracked changes. Outside Git, file-tool
writes are restorable while shell side effects remain visible in the diff.

```json
{
  "agent": {
    "maxSteps": 50,
    "maxToolCallsPerTurn": 16,
    "maxTotalToolCalls": 200,
    "maxParallelTools": 4,
    "maxResultChars": 50000,
    "toolRetryAttempts": 0,
    "toolRetryDelay": 500,
    "fallback": ["ollama/gpt-oss:20b"]
  }
}
```

Limits apply to a user turn and its delegated runs. `maxRetries` is accepted
as a legacy alias for `toolRetryAttempts`. Only read-only tools are eligible
for tool retry. Provider fallback runs on transient network/server failures,
not authentication/invalid-request errors or after text has already streamed.

## Models and providers

Resolution order: CLI `-m` → `BITCODE_MODEL` → config `model` → built-in fallback.
Explicit model names and custom provider settings are preserved.

| Provider | API | Key environment variable | Default model |
| --- | --- | --- | --- |
| `anthropic` | Messages | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` |
| `openai` | Responses | `OPENAI_API_KEY` | `gpt-6-astra` |
| `openrouter` | Chat Completions | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4.6` |
| `groq` | Chat Completions | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| `kimi` | Chat Completions | `MOONSHOT_API_KEY` | `kimi-k3.1-pro` |
| `kimi-code` | Chat Completions | `KIMI_API_KEY` | `k3.1-pro` |
| `ollama` | Chat Completions | none | `gpt-oss:20b` (or pick an installed one with `/models`) |
| `lmstudio` | Chat Completions | none | models loaded in LM Studio |

### Kimi Platform and Kimi Code

`kimi` connects to Kimi Platform at `https://api.moonshot.ai/v1`. `kimi-code`
connects to the Kimi Code membership service at `https://api.kimi.ai/coding/v1`.
They are deliberately separate providers: API keys, environment variables, base
URLs and model IDs are not interchanged. `/models` lists the family available to
the corresponding account, including K3.1 Pro and its high-speed variant.

```bash
bitcode login kimi
bitcode -m kimi/kimi-k3.1-pro

bitcode login kimi-code
bitcode -m kimi-code/k3.1-pro
```

For mainland China, set `providers.kimi.baseURL` to
`https://api.moonshot.cn/v1` and `providers.kimi-code.baseURL` to
`https://api.kimi.com/coding/v1` in `~/.bitcode/config.json`.

### Local models

Local models are discovered at runtime on each user's own machine — nothing is
hard-coded. `bitcode models` and `/models` ask the local servers what they have
(Ollama via `/api/tags`, any other OpenAI-compatible server via `/v1/models`)
and list exactly those models, with size and quantization when available.
Picking one with `/models` switches immediately and saves it as the default
`model` in `~/.bitcode/config.json`.

- Ollama honours `OLLAMA_HOST` (`host`, `host:port` or a full URL).
- LM Studio is listed when its server is running on `127.0.0.1:1234`.
- Any provider with `"api": "openai"` on a loopback address, or marked
  `"local": true` (e.g. llama.cpp, vLLM on another box), is discovered the same way.
- Local servers requiring authentication must be marked `"local": true`;
  discovery uses the provider's API key, with environment variables taking precedence.
- With no model configured and no Anthropic key, bitcode starts on an installed
  local model instead of failing.
- Asking for a model that is not installed reports it and suggests
  `ollama pull <model>` or `/models`.

`bitcode models --json` returns `{ providers, local: [{ name, baseURL, running, models }] }`.

The built-in fallback remains Anthropic. Add any compatible endpoint:

```json
{
  "model": "local/my-model",
  "providers": {
    "local": {
      "api": "openai",
      "baseURL": "http://127.0.0.1:8000/v1",
      "defaultModel": "my-model"
    },
    "openai": {
      "reasoningEffort": "medium",
      "maxOutputTokens": 16000
    }
  },
  "aliases": { "gpt": "openai/gpt-6-astra" }
}
```

`api: "openai"` retains the historical meaning **Chat Completions**;
`api: "responses"` selects Responses. Responses runs with `store: false` and
replays native output items, including encrypted reasoning, across tool rounds.
The adapters reject malformed tool arguments, provider error events, truncated
streams and incomplete model responses. Usage is recorded when reported by the
provider; `/status` token estimates for context size are approximate.

## Instructions, skills and custom commands

At startup the agent loads applicable ancestor/root `AGENTS.md` files and is
instructed to inspect nested instructions before editing those directories.
Skills are discovered from:

- `$BITCODE_HOME/skills/<name>/SKILL.md` (default `~/.bitcode/skills`)
- `<project>/.agents/skills/<name>/SKILL.md`
- `<project>/.bitcode/skills/<name>/SKILL.md`

Only names/descriptions enter the initial context. `read_skill` loads the full
instructions when needed. Project entries override user entries of the same name.

Custom command Markdown files are loaded from bundled `content/commands/`, the user's
`commands/` directory, then `<project>/.bitcode/commands/`. A subdirectory creates
a namespace, e.g. `repo/review.md` → `/repo:review`. `$ARGUMENTS` expands to the
text following the command. Bundled/custom commands also expand in one-shot
prompts. `@path` attaches bounded text-file contents to a user request.

Bundled namespaces include `/repo:review`, `/repo:test`, `/repo:fix`,
`/repo:explain`, plus `/btc:*`, `/ln:*`, `/liquid:*`, `/cashu:*`, and `/wl:*`.
Run `bitcode commands` for the complete catalog and descriptions.

Four Sats personas are bundled: **Node** (research), **Script** (implementation),
**Hash** (security analysis) and **Merkle** (review). Run `/subagent` to list them,
then `/subagent script <task>` to delegate. `/subagent -- <task>` explicitly
selects a generic agent; an unknown named persona returns an error.
The user's `agents/<name>.md` overrides the description and persona body.
Named Sats retain their code-enforced tool allowlists after an override.

## Sats companion

```bash
bitcode --sats
# Open the local URL printed in the terminal, then enter:
# /subagent node explain the architecture
# /subagent script implement the requested change
```

The browser shows four characters, six expressions each, and actual model,
tool, approval and completion events. Requests and approvals happen in the
terminal. Selecting a card filters the activity log. The observer binds to
`127.0.0.1` on a random port and requires the ephemeral link printed at startup.
It serves its fonts and assets locally, without telemetry or remote UI services.
`--sats` is interactive-only; one-shot prompts and commands cannot use it.

Node, Hash and Merkle receive read/query tools only. Script receives the exact
coding allowlist; its shell follows the normal permission mode. All four exclude
wallet, payment, signing, broadcast, arbitrary RPC and recursive delegation tools.
Each child mutation uses the parent's approval callback; approving a delegation
does not grant blanket permission to its later operations. `--permission`,
`--yolo` and one-shot automation keep their documented approval semantics.

The panel distinguishes pending approval, denial, execution, errors and runtime
limits. “Completed” means the agent loop finished; the CLI answer contains the
actual findings and verification. Reduced motion, hidden tabs and offscreen cards
pause animation. Closing the browser leaves the CLI task running. `/exit` and EOF
close the local server; Ctrl+C during a task requests cancellation.

`--no-session` disables automatic transcript saving, including with the companion.
It cannot be combined with `--resume` or `--continue`. Interactive command history
and an explicit `/session save` remain available.

See [the Sats guide](docs/sats.md) and [validation evidence](docs/sats-validation.md)
for the exact policies, event boundary, asset measurements and test coverage.

## MCP

Uses the official `@modelcontextprotocol/client` v2 SDK. Automatic negotiation
supports the **2026-07-28** protocol and legacy initialization; stdio and
Streamable HTTP are supported. For stdio, automatic negotiation can launch a
short-lived probe process before the actual server. Set `negotiation: "legacy"`
for older servers that should skip probing, or `protocolVersion: "2026-07-28"`
to pin the modern protocol.

```json
{
  "mcp": {
    "local": {
      "command": "node",
      "args": ["/absolute/path/server.mjs"],
      "env": { "SERVICE_MODE": "local" },
      "timeoutMs": 30000
    },
    "remote": {
      "url": "https://your-server.example/mcp",
      "headerEnv": { "Authorization": "MY_MCP_AUTHORIZATION" },
      "allowedTools": ["search", "lookup"],
      "trustReadOnlyAnnotations": false
    }
  }
}
```

For the example above, `MY_MCP_AUTHORIZATION` must contain the complete header
value (e.g. `Bearer …`). SDK-safe environment defaults are inherited by stdio
servers; pass additional variables explicitly through `env`. HTTP redirects
are rejected. Interactive OAuth login is not implemented.

Tool discovery handles pagination. Server failures are reported in `/mcp` and
`/doctor`; a failing server does not prevent other servers from loading.
Tool names are sanitized/bounded with a hash to avoid lossy-name collisions.
External tools require approval unless the user explicitly trusts the server's
read-only annotations. MCP errors retain their error status; structured content
is preserved. Connections close when the CLI exits.

## Plugins

Put `.mjs` files in the user's `plugins/` directory. Plugins are trusted local
code and can register tools and hook event listeners:

```js
export default function ({ registerTool, on }) {
  registerTool({
    name: "greet",
    description: "Return a greeting",
    mutating: false,
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false
    },
    run: async ({ name }, { signal }) => {
      signal?.throwIfAborted();
      return { greeting: `Hello, ${name}` };
    }
  });
  on("toolEnd", ({ tc }) => { /* inspect tc.name */ });
}
```

A tool may set `retryable: false`, `serial: true` or `financial: true`.
`serial: true` prevents overlap even for a tool that is logically read-only.
Plugins that fail to load are reported. Registering a tool with an existing
name overrides it; only load plugins you trust.

## Bitcoin integrations and verification scope

Bitcoin and Liquid queries use public endpoints unless overridden. LND/tapd
require configured REST endpoints, macaroons and optional pinned certificates.
Cashu requires `cdk-cli`; `cashu.cliPath` can select an installed binary. The
adapter matches the vendored CLI's mint/send/melt/restore/request arguments,
uses argument arrays instead of a shell, and redacts proof secrets when listing.
Wavelength requires `waved` and `wavecli` and currently exposes read-only tools.
CoinJoin round execution and Wavelength spending remain unimplemented.

`bitcoin_rpc` forwards only read-only Bitcoin Core methods (chain, block,
mempool, network, mining and fee queries, and decoding such as `decodepsbt` or
`testmempoolaccept`). Wallet, key, send, broadcast and node-control methods are
refused. `wallet_create` creates a wallet and never returns or accepts a
recovery phrase, and it never overwrites an existing wallet. Back up the seed
with `bitcode wallet seed` and restore one with `bitcode wallet import`; both
run only in an interactive terminal, where the phrase never reaches the agent.

No test sends real funds. The automated suite uses local model/MCP/HTTP servers,
real file/process operations and command fixtures for optional binaries. Live
cloud models and funded wallets require separate credentials/infrastructure.
`doctor` reports missing optional executables rather than claiming readiness.

## Development

```bash
npm run check       # syntax checks + tests
npm test            # bounded tests under tests/, excludes vendored dependencies
npm run lint        # syntax-check ESM files
npm run doctor
npm audit --omit=dev
```

CI installs with `npm ci --ignore-scripts` and runs checks on Node 22 and 24.
Source code lives in `src/`; `runtime.mjs` handles validation/call context,
`agent.mjs` scheduling, `providers.mjs` streaming, `mcp.mjs` integrations,
`processes.mjs` processes, `context.mjs` instructions/compaction, and
`workspace-tools.mjs` planning/Git/web/skills. The terminal theme remains based
on `brand/` (tokens in `brand/tokens/tokens.json`).

Protocol references used for this update: [OpenAI model guidance](https://developers.openai.com/api/docs/guides/latest-model),
[Responses function calling](https://developers.openai.com/api/docs/guides/function-calling),
[reasoning state](https://developers.openai.com/api/docs/guides/reasoning),
[MCP SDK v2 client](https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-client.html),
[MCP protocol negotiation](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions.html).
