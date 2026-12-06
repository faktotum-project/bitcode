# bitcode 1.0 architecture

## 1. Status and baseline

This document describes the implemented bitcode 1.0 architecture after Phases 0 through 6 of [docs/plans/buildphases-1.0.md](docs/plans/buildphases-1.0.md) and [docs/plans/main-update.md](docs/plans/main-update.md).

> **Test networks and test funds only:** Financial execution in bitcode 1.0 is restricted to test networks (`signet`, `testnet`, `testnet4`, `regtest`, `simnet`) and test funds only. Mainnet execution remains blocked across the unified finance engine, rail adapters, and Desktop finance service, and this notice stays active until an independent external security review of the financial boundary is completed (see [docs/security-audit-1.0.md](docs/security-audit-1.0.md)).

| Baseline | Value |
| --- | --- |
| Release track | bitcode 1.0 (`release/1.0`, Phases 0 through 6 implemented) |
| Shared package version | `0.4.0` in [package.json](package.json) and [desktop/package.json](desktop/package.json), read via [src/version.mjs](src/version.mjs) and checked by [scripts/version.mjs](scripts/version.mjs) before the final `1.0.0` release bump |
| Runtime | Node.js `>=22.0.0`, ESM |
| Static checks | `npm run lint` (`node --check` across workspace `.mjs` files), `npm run typecheck` (`tsc -p tsconfig.json`), 600-line source ceiling in `src/` and `desktop/core/` (`tests/lint.test.mjs`) |
| Coverage gates | [scripts/coverage.mjs](scripts/coverage.mjs): `src/` >= 78% lines / 74% branches / 73% functions; `agent core and finance` >= 93% lines / 80% branches / 90% functions |
| Direct CLI dependencies | 6 runtime packages in [package.json](package.json): `@modelcontextprotocol/client`, `@noble/hashes`, `@scure/bip32`, `@scure/bip39`, `@scure/btc-signer`, `ajv` |
| Desktop runtime dependencies | [desktop/package.json](desktop/package.json): `@kaleidorg/wdk-wallet-rln`, `@tetherto/wdk`, `@tetherto/wdk-wallet`, `node-pty` (Electron 44.5.1, Linux `.deb`, `.rpm`, `AppImage`) |

## 2. Implemented system overview

```text
CLI (bitcode.mjs -> src/cli.mjs -> src/commands/*.mjs)
  |
  +-- interactive TUI / REPL / one-shot / --finance / bitcode attach / bitcode finance
  |
  v
Shared agent and tool core
  |-- src/agent.mjs (effect gates, parallel read barriers, auto-compact, loop guard)
  |-- src/providers.mjs + src/model-catalog.mjs (Anthropic caching, multimodal, capabilities)
  |-- src/file-tools.mjs + src/mentions.mjs + src/project.mjs (confined workspace files)
  |-- src/secrets.mjs + src/child-env.mjs + src/checkpoint.mjs (redaction, env isolation, /undo)
  |
  v
Unified finance engine (src/finance/engine.mjs, store.mjs, review.mjs, agent.mjs)
  |-- rails: bitcoin, lightning, cashu, rgb (src/finance/rails/*.mjs)
  |-- agent tools prepare proposals only; execution requires interactive human confirmation
  |
  v
Desktop (desktop/core/controller.mjs -> controller/*.mjs, finance.mjs, attach.mjs, updater.mjs)
  |-- Electron main process owns secrets, approvals, policies, finance, and signed update checks
  +-- Bubblewrap worker (desktop/worker.mjs) uses shared src/file-tools.mjs over JSON RPC
```

### 2.1 Modular CLI, shared file tools, `@path` boundary, and TUI

The CLI entry point [bitcode.mjs](bitcode.mjs) delegates argument parsing (`parseArgs`) and command dispatch (`main`) to [src/cli.mjs](src/cli.mjs) (184 lines), which routes subcommands and session modes to focused modules under `src/commands/`:

| Module | Responsibility |
| --- | --- |
| [src/commands/repl.mjs](src/commands/repl.mjs) | Interactive REPL and fullscreen TUI loop, session persistence, `@path` media expansion, per-turn `TurnCheckpoint` |
| [src/commands/oneshot.mjs](src/commands/oneshot.mjs) | Single-prompt `-p` / `--print` execution; forces `requiresPaymentApproval(tool)` to `false` |
| [src/commands/finance.mjs](src/commands/finance.mjs) | Human-only `bitcode wallet <seed\|import>`, `bitcode finance <status\|policy\|prepare\|execute\|reconcile\|recover\|unlock>`, and `--finance` one-shot assistant |
| [src/commands/attach.mjs](src/commands/attach.mjs) | Client for `bitcode attach [list\|<session-id>]` over the Desktop Unix socket |
| [src/commands/slash.mjs](src/commands/slash.mjs) | Interactive `/plan`, `/build`, `/compact`, `/undo`, `/models`, `/profile`, `/session`, `/config`, `/doctor` handlers |
| [src/commands/doctor.mjs](src/commands/doctor.mjs) | Provider listing, local runtime discovery, hardware recommendations, extension loading (`loadExtensions`), and fallback resolution |
| [src/commands/runtime.mjs](src/commands/runtime.mjs) | Signal handling (`withInterrupt`), live event bus hook binding, `toolDiff`, and secret-key config redaction |
| [src/commands/help.mjs](src/commands/help.mjs) | `SLASH_COMMANDS`, slash menu builder, and CLI help text |

Node management commands (`bitcode node ...`) dispatch from `src/cli.mjs` to [src/node/cli.mjs](src/node/cli.mjs).

File operations are consolidated in a single shared 6-tool registry in [src/file-tools.mjs](src/file-tools.mjs) (`createFileTools`: `read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `glob`), together with `applyEdits`, `fileHash`, `assertFresh`, and `assertFreshContent`. Both the CLI tool builder ([src/tools.mjs](src/tools.mjs), which adds `patch` and `bash`) and the sandboxed Desktop worker ([desktop/worker.mjs](desktop/worker.mjs)) consume `createFileTools`, passing their own `resolvePath`, `filterSearchOutput`, and write/lease hooks as parameters. Cross-runtime parity is verified by [tests/file-tools-parity.test.mjs](tests/file-tools-parity.test.mjs).

Inline `@path` references in [src/mentions.mjs](src/mentions.mjs) (`expandMentions` and `expandMentionsWithMedia`) share the path-confinement implementation in [src/project.mjs](src/project.mjs) (`projectRoot`, `resolveWorkspacePath`, `relativeProjectPath`). `resolveWorkspacePath` resolves every existing ancestor via `realpathSync`, blocking relative traversal (`../`) and symlink escapes outside the workspace root. `isDeniedMentionPath` blocks `.bitcode`, `.aws`, `.ssh`, `.gnupg`, `.env`, and `.env.*` (except `.env.example`, `.env.sample`, `.env.template`) on both raw and realpathed relative paths. Text mentions cap at 10 MiB per file, 20,000 characters per mention, and 80,000 characters total; image mentions (`IMAGE_MEDIA_TYPES`: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) cap at 5 MiB per image (`DEFAULT_MAX_IMAGE_BYTES`) and 4 images per prompt (`DEFAULT_MAX_IMAGES`).

The fullscreen terminal UI under `src/tui/` is split into single-purpose modules: [src/tui/app.mjs](src/tui/app.mjs) (234 lines) coordinates [src/tui/render.mjs](src/tui/render.mjs), [src/tui/input-handler.mjs](src/tui/input-handler.mjs), [src/tui/overlays.mjs](src/tui/overlays.mjs), [src/tui/presenter.mjs](src/tui/presenter.mjs), [src/tui/clipboard.mjs](src/tui/clipboard.mjs) (including Wayland/X11/macOS image paste via `readClipboardImage`), and low-level screen/text helpers. Every `.mjs` module in `src/` and `desktop/core/` respects the 600-line maximum enforced by [tests/lint.test.mjs](tests/lint.test.mjs).

### 2.2 Agent loop, tool effects, and execution safety

`runAgent` in [src/agent.mjs](src/agent.mjs) enforces tool safety, concurrency ordering, context compaction, and loop detection:

- Tool effect classification ([src/tool-effects.mjs](src/tool-effects.mjs)): `toolEffect(tool)` classifies every tool into `read`, `local-write`, `node-state`, or `value-moving` (falling back from legacy `financial: true` to `value-moving` and `mutating: false` to `read`, otherwise `local-write`). `isMutating(tool)` in [src/runtime.mjs](src/runtime.mjs) returns `toolEffect(tool) !== "read"`. `VALUE_MOVING_TOOL_NAMES` (`btc_broadcast`, `taproot_asset_send`, `cashu_pay_request`, `cj_wallet_drain`) fail closed even when omitted from the active profile so coding sessions cannot probe wallet availability. Read-only runs (`--read-only`, `/plan`) filter `available` to `isReadOnlyTool(t) && t.name !== "subagent"`.
- Fail-closed approval enforcement: when `isMutating(tool)` is true, `runAgent` rejects execution if `typeof hooks.approve !== "function"`. Interactive CLI runs (`src/commands/repl.mjs`) never let `--yolo` (`full-auto`) or session `"always"` allowances bypass `requiresPaymentApproval(tool)`. One-shot CLI runs (`src/commands/oneshot.mjs`) return `false` for `requiresPaymentApproval(tool)`. In Desktop runs (`desktop/worker.mjs`), `controllerApproves` defers to controller RPCs (`mutation.acquire`, `rgb.call`, `network.fetch`, `node.call`), where the main process applies policy and asks the user.
- Parallel read execution with strict mutation barriers: within a turn, consecutive `read` calls batch into `reads` and run concurrently with `Promise.all(reads)` up to `limits.maxParallelTools` (default `4`), preserving original call order in `results`. Any `isMutating(tool)` or `tool.serial` call flushes pending reads before running sequentially, and subsequent reads wait until the mutation finishes. `runToolWithRetry` never retries mutating tools or tools with `retryable: false`.
- Automatic context compaction: before each model request, `compactThreshold` checks `limits.autoCompact` (default `true`), explicit `limits.autoCompactAt`, or `Math.floor(contextWindow * compactRatio)` (default `0.8` using the model's `contextWindow`). When `Math.max(beforeTokens, lastInputTokens) > threshold` and `canCompactContext(messages, limits.keepTurns)` is true, `assertCompactionTargetAllowed` verifies `localOnly` is not violated (refusing cloud targets without fallback), `hooks.onCheckpoint?.(messages)` saves the full uncompacted transcript to disk, and `compactContext` ([src/context.mjs](src/context.mjs)) summarizes older history while `findCompactionCut` preserves `keepTurns` (default `2`) and keeps assistant `toolCalls` paired with their `tool` results.
- Canonical loop guard: `toolCallSignature` normalizes each tool call with `stableValue` (recursive sorted-key JSON) and `detectToolLoop` compares against `limits.maxRepeatedToolCalls` (default `3`). It detects both consecutive identical calls and 2-tool alternating cycles (`A-B-A-B` across `2 * limit - 1` prior calls). When triggered, executed calls in the current turn are committed (`responses` `providerState` is dropped on partial truncation), `agent.loop_detected` is emitted on the event bus, `hooks.onLoopDetected` is called, and `runAgent` returns `[stopped: loop detected ...]` instead of exhausting `maxTotalToolCalls` (default `200`).
- Secret redaction and child environment isolation: `runAgent` passes every tool output through `redactSecrets(formatResult(...))` ([src/secrets.mjs](src/secrets.mjs)) before hooks, model requests, and transcripts see it, scrubbing PEM keys, BIP32 extended private keys (`xprv` family), WIF keys, API credentials, URL passwords, Cashu bearer tokens (`cashuA`/`cashuB`), Cashu proof `secret` fields, and 12+ word BIP39 phrases. Shell tools (`bash`, `exec_command`) build child environments through `childEnv` and `shellEnvPolicy` ([src/child-env.mjs](src/child-env.mjs)), stripping provider `keyEnv` variables (even if listed in `shell.envPassthrough`) and credential-shaped names (`SECRET_NAME`). In `full-auto` mode, [src/processes.mjs](src/processes.mjs) wraps commands in Linux Bubblewrap (`bwrap --die-with-parent --unshare-net --ro-bind / / --bind root root --bind /tmp /tmp --tmpfs /home ...`); if `bwrap` cannot create namespaces, [src/cli.mjs](src/cli.mjs) downgrades `full-auto` to `auto-edit` with `sandbox: false`.

### 2.3 Providers, capabilities, media, `web_search`, and local evals

[src/providers.mjs](src/providers.mjs) adapts three wire protocols behind `callModel`: `"anthropic"` (Anthropic Messages API), `"responses"` (OpenAI Responses API with `store: false` and `reasoning.encrypted_content`), and `"openai"` (OpenAI-compatible Chat Completions for cloud providers, Ollama, LM Studio, and QVAC). Streaming uses `node:http` and `node:https` directly so slow cold-loading local models do not trip undici headers timeouts, supports `idleTimeoutMs` retries before the first streamed delta (`IDLE_RETRIES = 2`), and fails closed on truncated (`length`, `max_tokens`, `content_filter`) or uncompleted streams without executing tools.

Prompt caching and token accounting:
- `callAnthropic` adds `cache_control: { type: "ephemeral" }` to the system prompt, the final tool definition, and up to two conversation breakpoints (the previous stable user/tool turn and the active tail, staying within 4 total breakpoints) unless `provider.promptCaching === false`.
- `normalizeUsage` maps Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens` and OpenAI Chat/Responses `cached_tokens` into `usage.cache_read_tokens` and `usage.cache_write_tokens`, surfaced through [src/work-meter.mjs](src/work-meter.mjs), CLI status, and Desktop run usage.

Multimodal image blocks and model capabilities:
- `toAnthropicUserContent`, `toOpenAIUserContent`, and `toResponsesUserContent` serialize `{ type: "image", mediaType, dataBase64 }` user blocks into each API's native image structure.
- [src/model-catalog.mjs](src/model-catalog.mjs) exports `MODEL_CAPABILITY_REGISTRY`, `modelCapabilities`, and `providerModels`, combining static family metadata, live provider endpoint metadata (`extractLiveCapabilities`), and local naming heuristics (`LOCAL_VISION_RE`, `LOCAL_REASONING_RE`) to supply `contextWindow`, `maxOutputTokens`, `tools`, `images`, `reasoning`, and `caching` to `/models`, `bitcode doctor`, image validation in `repl.mjs`/`oneshot.mjs`, and `agent.mjs` auto-compaction.

Guarded `web_search` and local-model tooling:
- `webSearchTool` in [src/workspace-tools.mjs](src/workspace-tools.mjs) declares `effect: "read"`, strips embedded URL credentials, bounds response bodies to 512 KiB, runs `redactSecrets` on URLs, titles, and snippets, and is disabled by default. [src/tools.mjs](src/tools.mjs) registers it only when explicitly requested (`webSearch: true` or `config.webSearch.enabled === true`) and strips any `web_search` tool whenever `finance`, `config.finance`, `localOnly`, or `config.localOnly` is true.
- [src/local-models.mjs](src/local-models.mjs) distinguishes discovery (`isLocalProvider`, honoring `local: true`) from locality enforcement (`isLoopbackProvider`, verifying the hostname resolves to loopback `127.0.0.1`, `localhost`, `::1`, `[::1]`, `0.0.0.0`, or `127.x.y.z`).
- [src/local-evals.mjs](src/local-evals.mjs) and [scripts/evals/local-models.mjs](scripts/evals/local-models.mjs) (`npm run eval:local`) evaluate Ollama, LM Studio, and QVAC loopback servers (plus an offline `--mock` mode) on four tasks (`tool_call_schema`, `argument_discipline`, `short_coding`, `finance_proposal`) under `localOnly: true`. `recommendLocalModel` matches `LOCAL_MODEL_PROFILES` and observed eval scores against detected RAM/VRAM for `bitcode doctor` ([src/diagnostics.mjs](src/diagnostics.mjs)) and `/models` ([src/cli-pickers.mjs](src/cli-pickers.mjs), [src/commands/doctor.mjs](src/commands/doctor.mjs)).

### 2.4 Unified finance engine and payment rails

```text
Agent proposal tool / CLI prepare / Desktop finance.*.prepare
  |
  v
prepareProposal (src/finance/engine.mjs)
  |-- adapter.context(config)         -> verify test network & node/mint/Esplora
  |-- adapter.intent(input)           -> pure input validation before network IO
  |-- adapter.prepare(ctx, intent)    -> query balances/fees/quote/precision; build draft
  |-- proposalId(proposal)            -> SHA-256 over canonical sorted non-outcome fields
  +-- locked store.update()           -> check policyVersion, TTL (<=15m), conflicts,
                                         BigInt daily limit & minReserveSats; append audit.jsonl
                                         (fsync) + atomic state.json; return publicProposal()
  |
  v
Human review (bitcode finance execute <id>  OR  Desktop UI origin ui:\d+ with confirmedId)
  |
  v
executeProposal (src/finance/engine.mjs)
  |-- require typeof approve === "function", verify proposalId(p) === p.id, network, expiry
  |-- approve(publicProposal(p))      -> TTY types full 64-hex ID / Desktop confirms card
  |-- adapter.live(ctx, p)            -> re-verify live wallet/node/asset balance & identity
  |-- locked store.update()           -> re-check policyVersion, expiry, checkPolicy;
  |                                      set status="executing", append "approved" audit (fsync)
  +-- adapter.execute(ctx, p, record) -> record() allows OUTCOME_FIELDS only and persists
                                         in-flight reference (txid / sendStartedAt);
                                         NotExecutedError -> "rejected"; ambiguous error -> "unknown"
```

Proposal identity, locking, and redaction in [src/finance/store.mjs](src/finance/store.mjs) and [src/finance/engine.mjs](src/finance/engine.mjs):
- `financeDir(root)` stores state in `<bitcodeHome()>/finance` and throws if `path.resolve` or `realpathSync` places it inside the project workspace. Directory permissions are `0o700`, and `state.json`, `audit.jsonl`, and `lock` use `0o600`.
- `openFinanceStore` acquires an exclusive lock file (`openSync(lock, "wx", 0o600)`) containing the owner PID (`fsyncSync`), polling via `Atomics.wait` up to 10 seconds before failing with the lock path. `recoverFinanceLock` (`bitcode finance unlock`) removes a stale lock only if `process.kill(pid, 0)` throws `ESRCH` and the human confirms interactively with `"UNLOCK"`.
- Every mutation appends events to `audit.jsonl` with `fsyncSync` before writing `state.json` via temporary file, `fsyncSync`, `chmodSync(0o600)`, `renameSync`, and directory `fsyncSync`.
- `proposalId(proposal)` computes SHA-256 over canonical key-sorted JSON (`canonical`) of every field except `id`, `status`, and `OUTCOME_FIELDS` (`txid`, `sendStartedAt`, `feePaidSats`, `preimage`, `failureReason`, `token`, `tokenHash`). Both `store.read()` and `assertProposal()` recompute `proposalId(p)` and fail closed on tampering. During `execute` and `reconcile`, `outcomeFields()` rejects any patch touching approval-bound fields.
- `PRIVATE_FIELDS` (`psbt`, `token`, `proofs`) are stripped from `publicProposal()` and from `state.json`/`audit.jsonl` updates (`withoutPrivate`).
- `checkPolicy` performs `BigInt` arithmetic over `ACTIVE_STATES` (`prepared`, `executing`, `submitted`, `unknown`) and same-day settled payments so concurrent proposals cannot breach `dailyLimitSats` or `minReserveSats`.
- [src/finance/review.mjs](src/finance/review.mjs) (`proposalFields` and `proposalText`) generates one canonical field summary for agent tool results, terminal `reviewCard` ([src/cli-brand.mjs](src/cli-brand.mjs)), plain terminal prompts, and Desktop review cards.
- In `--finance` mode ([src/finance/agent.mjs](src/finance/agent.mjs), [src/commands/finance.mjs](src/commands/finance.mjs)), `assertFinanceModel` enforces a loopback HTTP `openai`-compatible model, disables fallbacks and `--resume`, and exposes only `finance_status` and `finance_prepare*`.

| Rail / Component | Source | Implemented behavior and safety checks |
| --- | --- | --- |
| Bitcoin on-chain | [src/finance/rails/bitcoin.mjs](src/finance/rails/bitcoin.mjs), [src/bitcoin/tools.mjs](src/bitcoin/tools.mjs) | Test networks (`signet`, `testnet`, `testnet4`) with explicit loopback HTTP Esplora (`127.0.0.1` or `[::1]`). `wallet_send` prepares proposals only (`local-write`). Reserves input `outpoints` across active proposals; signs PSBT locally without broadcasting first (`record({ txid }, "signed")`); verifies broadcast `txid` and reconciles recipient output and fee (`<= proposal.feeSats`). `bitcoin_rpc` enforces `READ_ONLY_RPC_METHODS`; `wallet_create` takes no mnemonic; `bitcode wallet seed` / `import` stay TTY-only. |
| Lightning | [src/finance/rails/lightning.mjs](src/finance/rails/lightning.mjs), [src/lightning/tools.mjs](src/lightning/tools.mjs) | Test networks verified via `lnd.getInfo()`. `ln_invoice_pay` prepares proposals only (`local-write`). Decodes whole-sat BOLT11 invoices (`amountMsat % 1000 === 0`), cross-checks `decodePayReq`, blocks self-payment, caps routing fees with `feeLimitSats`, prevents duplicate `paymentHash`, records `sendStartedAt` before `payInvoice`, rejects over-limit settled fees, and reconciles via `listPayments`. `ln_invoice_create` has `effect: "node-state"`. |
| Cashu ecash | [src/finance/rails/cashu.mjs](src/finance/rails/cashu.mjs), [src/cashu/tools.mjs](src/cashu/tools.mjs) | Test networks (`testnet`, `regtest`, `signet`, `testnet4`, `simnet`) and unit `"sat"`; blocks `MAINNET_MINT_HOSTS`, mainnet BOLT11, and mint `/v1/info` reporting `mainnet`. Supports `send` (with optional `locktimeSeconds`; records `tokenHash` in state/audit while withholding raw `token` from `state.json`, `audit.jsonl`, and `publicProposal`) and `melt` (checks NUT-3/NUT-5, binds `meltQuote` `fee_reserve`, prevents duplicate `paymentHash`). `cashu_send` and `cashu_melt` prepare proposals only; `cashu_mint`, `cashu_mint_pending`, and `cashu_create_request` have `effect: "node-state"`; `cashu_list_proofs` and `redactSecrets` scrub proof secrets and `cashuA`/`cashuB` tokens. |
| RGB via `kaleido-mcp` | [src/finance/rails/rgb.mjs](src/finance/rails/rgb.mjs), [src/rgb/format.mjs](src/rgb/format.mjs), [src/rgb/tools.mjs](src/rgb/tools.mjs) | Test networks (`testnet`, `testnet4`, `signet`, `regtest`) verified via `/networkinfo` (mapping `SignetCustom` to `signet` and rejecting `KALEIDO_NETWORK` contradictions). Enforces blinded `utxob` recipients (rejects `wvout` and `bc:` prefixes). `parseUnits` and `formatUnits` convert display amounts to exact `BigInt` base units from authoritative node `precision`, rejecting scientific notation, excess decimals, and safe-integer overflows; verifies lossless round-trip when `kaleido-mcp` takes display units, reserves `spendableBaseUnits` across active proposals, and verifies `amount_raw === baseUnits` on `execute` and `reconcile`. `send_asset` prepares proposals only; other mutating RGB MCP tools in `rgb` profile keep `financial: true`. |
| Legacy / adjacent tools | [src/lightning/tapd.mjs](src/lightning/tapd.mjs), [src/cashu/tools.mjs](src/cashu/tools.mjs), [src/coinjoin/tools.mjs](src/coinjoin/tools.mjs), [src/liquid/tools.mjs](src/liquid/tools.mjs), [src/wavelength/tools.mjs](src/wavelength/tools.mjs) | `btc_broadcast`, `taproot_asset_send`, `cashu_pay_request`, and `cj_wallet_drain` remain direct `effect: "value-moving"` tools (outside `src/finance/engine.mjs`, always requiring human approval in interactive runs and denied in one-shot/`--finance`). `liquid_*` and Phase 1 Wavelength (`wl_*` filtered by `side_effect === false`) are read-only. |

### 2.5 Desktop architecture

[desktop/core/controller.mjs](desktop/core/controller.mjs) (170 lines) acts as the single authority over projects, sessions, runs, queues, leases, approvals, policies, and finance, delegating to modular areas under `desktop/core/controller/` (`constants.mjs`, `approvals.mjs`, `models.mjs`, `projects.mjs`, `runs.mjs`, `sessions.mjs`) alongside [desktop/core/finance.mjs](desktop/core/finance.mjs), [desktop/core/rgb.mjs](desktop/core/rgb.mjs), [desktop/core/attach.mjs](desktop/core/attach.mjs), [desktop/core/updater.mjs](desktop/core/updater.mjs), [desktop/core/lan.mjs](desktop/core/lan.mjs), and [desktop/core/sandbox.mjs](desktop/core/sandbox.mjs).

Worker isolation and shared tools:
- [desktop/core/sandbox.mjs](desktop/core/sandbox.mjs) runs [desktop/worker.mjs](desktop/worker.mjs) inside Bubblewrap (`--unshare-all`, `--die-with-parent`, `--new-session`, `--clearenv`, read-only `/usr` and `/app`, writable `/workspace`, `BITCODE_HOME=/home/agent/.bitcode`, no host home or `/run`).
- Provider credentials (`secrets`), LND/tapd macaroons, wallet files, and RGB connections stay in the Electron main process. The worker calls `createFileTools` from `src/file-tools.mjs` with `workspacePath` boundary checks, denied-path search filtering (`.bitcode`, `.aws`, `.ssh`, `.gnupg`), and `mutation.acquire` / `mutation.release` lease RPCs, and proxies model calls, network fetches, node actions, and RGB calls to the controller.

Human-origin enforcement, attach socket, checkpoints, and updates:
- Controller `invoke(method, params, origin)` enforces `HUMAN` (`/^(ui:\d+|tray)$/`) for `HUMAN_METHODS`, `node.execute`, `updater.verify`, and `finance.human`. Financial execution RPCs (`finance.bitcoin.execute`, `finance.lightning.execute`, `finance.cashu.execute`, `finance.rgb.execute`) additionally enforce `/^(ui:\d+)$/` and `proposalId === confirmedId` in [desktop/core/finance.mjs](desktop/core/finance.mjs). Backend environment proofs verify Bitcoin/Liquid genesis blocks (`GENESIS`), LND `getInfo`, Cashu mint allowlist plus verified test Lightning node, and RGB `/networkinfo`; production and unknown backends remain read-only.
- [desktop/core/attach.mjs](desktop/core/attach.mjs) serves a Unix domain socket at `<home>/attach.sock` (`0o700` parent directory, `0o600` socket) for `bitcode attach`. It refuses non-socket paths (`INVALID_PATH`) and active sockets (`ATTACH_ACTIVE`), removes stale sockets cleanly, strips `digest` from `approval` stream events and `session.history`, allows only `ATTACH_METHODS` (`chat.submit` without slash commands, `session.list`, `session.open`) plus `ping` and session streaming, and rejects `FORBIDDEN_METHOD_RE` (`finance.*`, `rgb.*`, `approval.*`, `run.revert`, `policy.*`, `settings.*`, `mode.*`, and similar control methods) with `FORBIDDEN_ORIGIN`. LAN HTTPS mode ([desktop/core/lan.mjs](desktop/core/lan.mjs)) restricts `origin === 'remote'` to `chat.submit` without slash commands.
- [desktop/core/controller/approvals.mjs](desktop/core/controller/approvals.mjs) checks `isExcludedCheckpointPath(rel, root, ctx.home)` ([src/checkpoint.mjs](src/checkpoint.mjs)) in `checkpointBefore`, `checkpointAfter`, `checkpointView`, and `run.revert`, preventing timeline snapshots or reverts from touching `.bitcode`, `.aws`, `.ssh`, `.gnupg`, `finance/{state.json*,audit.jsonl,lock}`, or `BITCODE_HOME` / Desktop `home`.
- [desktop/core/updater.mjs](desktop/core/updater.mjs) implements `checkForUpdate` (`updater.check`) and `verifyReleaseArtifact` (`updater.verify`). It restricts manifest fetches to HTTPS URLs on `ALLOWED_GITHUB_HOSTS`, verifies cryptographic signatures over `SHA256SUMS` (Ed25519, Ed448, ECDSA, RSA via `node:crypto`), rejects unsafe filenames in `parseChecksums`, verifies artifact SHA-256 digests with `timingSafeEqual`, checks SemVer ordering (`compareSemver`), and always sets `autoInstall: false` and `requiresUserConfirmation: true`. Linux releases in [desktop/package.json](desktop/package.json) build `.deb`, `.rpm`, and `AppImage` (`x64` and `arm64`); macOS Desktop distribution is deferred post-1.0 because Bubblewrap is Linux-only and requires a dedicated macOS sandbox design.

## 3. Financial invariants

- Proposal-only model surface: agent tools on Bitcoin (`wallet_send`), Lightning (`ln_invoice_pay`), Cashu (`cashu_send`, `cashu_melt`), RGB (`send_asset`), and `--finance` (`finance_prepare*`) only write `prepared` proposals and never hold signing or broadcast calls.
- Canonical proposal binding: `proposalId` hashes all non-outcome fields in deterministic sorted JSON; `store.read()`, `assertProposal()`, and `outcomeFields()` fail closed if any bound field changes or a rail returns non-outcome keys.
- Exact integer arithmetic: Bitcoin/Lightning/Cashu amounts and reservations use safe integers and `BigInt` sums in satoshis; RGB amounts convert display values to `BigInt` base units via `parseUnits` against authoritative node precision with zero floating-point scaling.
- Pre-preparation and pre-execution checks: policy limits (`maxPaymentSats`, `dailyLimitSats`, `maxFeeSats`, `minReserveSats`) and rail-specific conflicts (UTXOs, duplicate BOLT11/RGB invoices, spendable RGB balance) are checked under lock at prepare time and re-checked against live balances and `policyVersion` before transitioning to `executing`.
- Single-use approval and crash safety: `executeProposal` transitions `prepared` to `executing` under an exclusive `0o600` cross-process lock after recording `"approved"` in `audit.jsonl` (`fsyncSync`); pre-execution failures (`NotExecutedError`) release to `rejected`, while post-start failures or crashes settle as `unknown` with budget reserved until `reconcileProposal` or `recoverProposal`.
- Secret and token isolation: `PRIVATE_FIELDS` (`psbt`, `token`, `proofs`) stay out of `publicProposal`, `state.json`, and `audit.jsonl`; `redactSecrets` removes keys, recovery phrases, credentials, and Cashu bearer tokens/proof secrets before model requests, hooks, or saved transcripts.
- Backend-proven test-network confinement: every rail verifies test-network status against the live node, mint, or Esplora backend before preparing or executing.
- Rollback isolation: CLI `/undo` and Desktop `run.revert` exclude financial state, wallets, and secret directories via `isExcludedCheckpointPath`.

## 4. Security boundaries and known limits

The 10 security rows below track the baseline audit against Phases 0 through 6. Each row records whether the risk is `Closed` or `Narrowed` and lists the exact remaining limits.

| Priority | Baseline evidence | Required correction | Status |
| --- | --- | --- | --- |
| Blocking | `runAgent` checks `hooks.approve` only when present | Deny non-`read` execution when trusted approval authority is missing; protect executor as well as UI | Closed: `runAgent` denies every non-`read` tool when `typeof hooks.approve !== "function"`, and `VALUE_MOVING_TOOL_NAMES` fail closed even when omitted from the profile; Desktop worker defers explicitly to controller policy and human approval RPCs. |
| Blocking | CLI `requiresPaymentApproval` defeats `--yolo`, but one-shot `--allow-payments` authorizes financial tools wholesale | Remove blanket payment authorization; require reviewed, transaction-bound approval | Closed: `--allow-payments` was removed (`src/cli.mjs` throws); one-shot mode returns `false` for `requiresPaymentApproval`; `--yolo` and session `"always"` allowances never cover payments; Bitcoin, Lightning, Cashu, and RGB sends execute only via `bitcode finance execute <id>` or Desktop `ui:\d+` confirmation. |
| Blocking | Shell children inherit environment; unsandboxed processes run with user access; plugins execute arbitrary JS in-process | Keep signing secrets outside the agent's accessible capabilities and confine execution | Narrowed: `bash` and `exec_command` filter secrets and provider keys via `childEnv`; Desktop workers and CLI `full-auto` shell commands run inside Linux Bubblewrap (`--unshare-net` / `--unshare-all`, fresh `HOME`). Remaining limit: unsandboxed CLI modes (`suggest`, `auto-edit`, or `full-auto` downgraded when `bwrap` is unavailable) still run user-privileged processes, `~/.bitcode/plugins/*.mjs` execute arbitrary JS in-process, and macOS sandbox design is post-1.0. |
| Blocking | `bitcoin_rpc` passes arbitrary methods; `wallet_create` accepts mnemonic arguments | Restrict financial RPC capabilities; move seed import/reveal to a human-only path | Closed: `bitcoin_rpc` enforces `READ_ONLY_RPC_METHODS` (`src/bitcoin/tools.mjs`); `wallet_create` accepts no arguments and never returns the seed; mnemonic reveal and import exist only in interactive `bitcode wallet seed` and `bitcode wallet import` (`src/commands/finance.mjs`). |
| Blocking | Tool arguments, formatted results and exception text enter conversation/hooks/session state | Apply safe projections before observers, persistence and model requests; prevent secret ingress | Narrowed: `redactSecrets` (`src/secrets.mjs`) redacts PEM/WIF/extended keys, credentials, URL passwords, Cashu `cashuA`/`cashuB` tokens, Cashu proof secrets, and BIP39 phrases from all tool results; `openFinanceStore` strips `PRIVATE_FIELDS` (`psbt`, `token`, `proofs`) and excludes raw Cashu tokens from state/audit; Desktop `Redactor` scrubs API keys from logs/deltas/checkpoints. Remaining limit: model-written tool arguments and signed transaction hex returned directly (such as `cj_wallet_drain` with `broadcast: false`) still pass, and `wallet.mjs` reads the mnemonic in-process until a separate OS signer process is added post-1.0. |
| Blocking | Provider fallback, model switching, session resume and compaction can reuse context | Establish local-only restrictions before financial prompts and retain them across every inference path | Narrowed: `--finance` disables fallback (`fallbacks: []`) and `--resume`, and enforces a loopback HTTP `openai` endpoint (`assertFinanceModel`); auto-compaction (`assertCompactionTargetAllowed`) and Desktop `localOnly` (`askModel`, `modelRequest`, `audio.transcribe`) refuse cloud endpoints. Remaining limit: non-`--finance` CLI sessions remain user-controlled across model switching and session resume. |
| High | `isLocalProvider` trusts `local: true`; extensions and web tools can communicate externally | Validate allowed inference endpoints/runtime and restrict egress | Narrowed: Desktop `localOnly` uses `isLoopbackProvider`; `--finance` requires loopback HTTP; Bitcoin rail requires explicit loopback HTTP Esplora; RGB rail probes `/networkinfo`; `web_search` is opt-in and always stripped when `finance` or `localOnly` is active. Remaining limit: `isLocalProvider` (`local: true`) still drives model discovery, and `web_fetch` and external MCP servers can make network calls outside `localOnly` and Bubblewrap workers. |
| High | Approval precedes `wallet_send` preparation; displayed arguments can omit calculated fees | Prepare and verify a concrete proposal before human review and signing | Narrowed (Closed for Bitcoin, Lightning, Cashu send/melt, and RGB): `wallet_send`, `ln_invoice_pay`, `cashu_send`, `cashu_melt`, and RGB `send_asset` prepare policy-checked, hash-bound proposals with calculated fees/base units and canonical review cards before execution. Remaining limit: Taproot Assets (`taproot_asset_send`) and legacy direct tools (`cashu_pay_request`, `cj_wallet_drain`, `btc_broadcast`) remain on the direct `value-moving` tool-approval path outside `src/finance/engine.mjs`. |
| High | `ln_invoice_create` is marked `mutating: false` despite creating node state | Separate read-only, local preparation and value-moving actions | Closed: `src/tool-effects.mjs` classifies tools as `read`, `local-write`, `node-state`, or `value-moving`; `ln_invoice_create`, `cashu_mint`, `cashu_mint_pending`, and `cashu_create_request` declare `effect: "node-state"` and are excluded from `--read-only` and `/plan`. |
| High | Coding checkpoints can include application state if stored inside the workspace | Keep secrets and financial state outside generic snapshot/undo paths | Closed: `isExcludedCheckpointPath` (`src/checkpoint.mjs`) excludes `.bitcode`, `.aws`, `.ssh`, `.gnupg`, `finance/{state.json*,audit.jsonl,lock}`, and `BITCODE_HOME` / Desktop `home` from CLI `TurnCheckpoint` (`/diff`, `/undo`) and Desktop timeline snapshots and `run.revert`. |

Post-1.0 security and platform items tracked outside the 1.0 release scope:
- External security review gate: keep test-funds-only active and keep mainnet spending blocked until an external audit of the financial boundary is complete (legacy `bitcoin.allowMainnetSpend` in [src/bitcoin/network.mjs](src/bitcoin/network.mjs) also stays off by default and unused by the finance engine).
- Separate OS signer process: isolate signing keys, BIP39 mnemonics, and node macaroons into a dedicated OS process separated from the agent and CLI runtime.
- WDK wallet backend evaluation: `@tetherto/wdk` and `@kaleidorg/wdk-wallet-rln` currently power read-only RGB overview queries in [desktop/core/rgb.mjs](desktop/core/rgb.mjs); evaluating WDK as a transaction-signing wallet backend is deferred until post-1.0 contract verification against frozen proposals.
- Taproot Assets and remaining legacy tools: migrate `taproot_asset_send`, `cashu_pay_request`, and `cj_wallet_drain` into the unified proposal engine.
- macOS sandbox boundary: design a macOS isolation mechanism (such as Seatbelt or container isolation) before enabling Desktop runs outside Linux.
