# bitcode 1.0 external security audit pack

External security review pack covering bitcode's financial boundary, enforced invariants across CLI and Desktop, reproducible security and concurrency tests, and known remaining limits.

> **Test networks and test funds only:** Mainnet financial execution remains disabled across the unified finance engine, rail adapters, and Desktop finance service. This restriction and the "test networks / test funds only" notice stay active until an independent reviewer completes and signs off on this security audit.

## 1. Review scope and codebase map

Target baseline: bitcode 1.0 release track (`release/1.0`, shared package version `0.4.0` prior to final release bump, Node.js `>=22.0.0` ESM). See [ARCHITECTURE.md](../ARCHITECTURE.md) for the full subsystem overview.

| Security surface | Primary files to inspect |
| --- | --- |
| Agent loop and effect gates | [src/agent.mjs](../src/agent.mjs), [src/tool-effects.mjs](../src/tool-effects.mjs), [src/runtime.mjs](../src/runtime.mjs), [src/subagents.mjs](../src/subagents.mjs) |
| Unified finance core | [src/finance/engine.mjs](../src/finance/engine.mjs), [src/finance/store.mjs](../src/finance/store.mjs), [src/finance/review.mjs](../src/finance/review.mjs), [src/finance/agent.mjs](../src/finance/agent.mjs) |
| Payment rail adapters | [src/finance/rails/index.mjs](../src/finance/rails/index.mjs), [src/finance/rails/bitcoin.mjs](../src/finance/rails/bitcoin.mjs), [src/finance/rails/lightning.mjs](../src/finance/rails/lightning.mjs), [src/finance/rails/cashu.mjs](../src/finance/rails/cashu.mjs), [src/finance/rails/rgb.mjs](../src/finance/rails/rgb.mjs) |
| Legacy / protocol tool wrappers | [src/bitcoin/tools.mjs](../src/bitcoin/tools.mjs), [src/bitcoin/wallet.mjs](../src/bitcoin/wallet.mjs), [src/lightning/tools.mjs](../src/lightning/tools.mjs), [src/cashu/tools.mjs](../src/cashu/tools.mjs), [src/cashu/wallet.mjs](../src/cashu/wallet.mjs), [src/rgb/tools.mjs](../src/rgb/tools.mjs), [src/rgb/format.mjs](../src/rgb/format.mjs), [src/coinjoin/tools.mjs](../src/coinjoin/tools.mjs) |
| Redaction, env, files, checkpoints | [src/secrets.mjs](../src/secrets.mjs), [src/child-env.mjs](../src/child-env.mjs), [src/project.mjs](../src/project.mjs), [src/mentions.mjs](../src/mentions.mjs), [src/file-tools.mjs](../src/file-tools.mjs), [src/checkpoint.mjs](../src/checkpoint.mjs), [src/permissions.mjs](../src/permissions.mjs), [src/processes.mjs](../src/processes.mjs), [src/workspace-tools.mjs](../src/workspace-tools.mjs) |
| CLI entry and commands | [src/cli.mjs](../src/cli.mjs), [src/commands/finance.mjs](../src/commands/finance.mjs), [src/commands/oneshot.mjs](../src/commands/oneshot.mjs), [src/commands/repl.mjs](../src/commands/repl.mjs), [src/commands/attach.mjs](../src/commands/attach.mjs) |
| Desktop controller and worker | [desktop/core/controller.mjs](../desktop/core/controller.mjs), [desktop/core/controller/approvals.mjs](../desktop/core/controller/approvals.mjs), [desktop/core/controller/constants.mjs](../desktop/core/controller/constants.mjs), [desktop/core/controller/runs.mjs](../desktop/core/controller/runs.mjs), [desktop/core/controller/models.mjs](../desktop/core/controller/models.mjs), [desktop/core/finance.mjs](../desktop/core/finance.mjs), [desktop/core/rgb.mjs](../desktop/core/rgb.mjs), [desktop/core/attach.mjs](../desktop/core/attach.mjs), [desktop/core/updater.mjs](../desktop/core/updater.mjs), [desktop/core/sandbox.mjs](../desktop/core/sandbox.mjs), [desktop/core/primitives.mjs](../desktop/core/primitives.mjs), [desktop/worker.mjs](../desktop/worker.mjs) |

## 2. Threat model and untrusted inputs

bitcode treats the following inputs as untrusted and potentially adversarial:

| Untrusted source | Attack vector | Boundary defense |
| --- | --- | --- |
| Model output | Crafted tool arguments, probing hidden wallet tools, claiming a payment succeeded when only prepared, repeated identical tool loops | AJV schema validation (`validateArgs`), `VALUE_MOVING_TOOL_NAMES` fail-closed denial, proposal-only tools, canonical loop guard (`maxRepeatedToolCalls`), human-only execution |
| Invoices and payment requests | Mainnet BOLT11 (`lnbc`) or RGB (`bc:`) invoices, fractional millisatoshis, expired invoices, witness (`wvout`) RGB targets, mismatched `contract_id`, injected transport endpoints | Pre-network `adapter.intent()` parsing and rejection, `INVOICE_PREFIXES` and `ALLOWED_INVOICE_NETS` checks, `utxob`-only enforcement |
| Asset metadata and node/mint responses | Precision tampering, floating-point rounding drift in `kaleido-mcp`, forged `amount_raw`, inflated melt `fee_reserve`, fee overrun on settlement, misconfigured network mismatch | Authoritative `precision` checks, pure `BigInt` `parseUnits` and `sendAssetIsDisplayUnits` round-trip check, `amount_raw` verification, `feeLimitSats` checks, backend `/networkinfo` and Esplora genesis verification |
| External MCP tool responses and web data | Prompt injection, embedded private keys/tokens, `readOnlyHint` spoofing by untrusted MCP servers | Explicit system instruction framing, `redactSecrets` over all tool output, `mcp.mjs` ignoring remote annotations unless `trustReadOnlyAnnotations: true` is locally configured, `web_search` disabled in `--finance` and `localOnly` |
| Workspace files and symlinks | `AGENTS.md` prompt injection, `@path` traversal (`../`), symlinks pointing to `~/.ssh` or `~/.bitcode`, checkpoint `/undo` reverting `finance/state.json` | `resolveWorkspacePath` ancestor `realpathSync` confinement, `isDeniedMentionPath`, `isExcludedCheckpointPath`, `financeDir` refusing paths inside the workspace |
| Non-UI IPC, attach, and LAN origins | Sandboxed worker, `bitcode attach` client, or LAN browser attempting `approval.resolve`, `finance.*.execute`, `run.revert`, or slash commands | `HUMAN` origin regex (`/^(ui:\d+|tray)$/`), `finance.*.execute` UI-only regex (`/^(ui:\d+)$/`) plus `proposalId === confirmedId`, `ATTACH_METHODS` / `REMOTE_METHODS` allowlists, `FORBIDDEN_METHOD_RE`, `digest` scrubbing |

## 3. Financial boundary invariants

### Fail-closed execution and origin enforcement

- Missing approval handler: `runAgent` ([src/agent.mjs](../src/agent.mjs)) calls `isMutating(tool)` (`toolEffect(tool) !== "read"`) and denies execution whenever `typeof hooks.approve !== "function"`.
- Hidden tool oracle prevention: `VALUE_MOVING_TOOL_NAMES` in [src/tool-effects.mjs](../src/tool-effects.mjs) (`btc_broadcast`, `taproot_asset_send`, `cashu_pay_request`, `cj_wallet_drain`) returns `"tool call denied by the user"` even if the tool is absent from the active profile.
- Blanket one-shot approval removed: `--allow-payments` throws an error in [src/cli.mjs](../src/cli.mjs). `oneShot` in [src/commands/oneshot.mjs](../src/commands/oneshot.mjs) forces `requiresPaymentApproval(tool)` to return `false`. Interactive `--yolo` and session `"always"` allowances in [src/commands/repl.mjs](../src/commands/repl.mjs) never bypass `requiresPaymentApproval(tool)`.
- Local finance mode confinement: `--finance` ([src/commands/finance.mjs](../src/commands/finance.mjs), [src/finance/agent.mjs](../src/finance/agent.mjs)) refuses `--resume`, sets `fallbacks: []`, enforces a loopback HTTP OpenAI-compatible model via `assertFinanceModel`, blocks `web_search`, and exposes only `finance_status` and `finance_prepare*`.
- Desktop human-origin enforcement: [desktop/core/finance.mjs](../desktop/core/finance.mjs) enforces `/^(ui:\d+)$/` on `finance.bitcoin.execute`, `finance.lightning.execute`, `finance.cashu.execute`, and `finance.rgb.execute`, and verifies `proposalId === confirmedId`. [desktop/core/attach.mjs](../desktop/core/attach.mjs) binds `<home>/attach.sock` with `0o600` permissions, removes `digest` from approval events and `session.history`, and rejects `FORBIDDEN_METHOD_RE` and slash commands with `FORBIDDEN_ORIGIN`.
- Desktop worker isolation: [desktop/core/sandbox.mjs](../desktop/core/sandbox.mjs) spawns [desktop/worker.mjs](../desktop/worker.mjs) inside Bubblewrap (`--unshare-all`, `--clearenv`, no host home, no `/run`, no provider keys), routing file writes and RGB calls through controller policy and human approval RPCs (`mutation.acquire`, `rgb.call`).

### Proposal-only agent tools

- `wallet_send` ([src/bitcoin/tools.mjs](../src/bitcoin/tools.mjs)), `ln_invoice_pay` ([src/lightning/tools.mjs](../src/lightning/tools.mjs)), `cashu_send` and `cashu_melt` ([src/cashu/tools.mjs](../src/cashu/tools.mjs)), RGB `send_asset` ([src/rgb/tools.mjs](../src/rgb/tools.mjs)), and all `finance_prepare*` tools ([src/finance/agent.mjs](../src/finance/agent.mjs)) declare `effect: "local-write"` (via `mutating: true`, `financial: false` on RGB `send_asset`) and invoke `prepareProposal`.
- None of those tools hold signing, melting, or broadcast authority. Execution occurs only when a human confirms the canonical review fields in `bitcode finance execute <id>` (typing the full 64-hex proposal ID on an interactive TTY) or in the Desktop UI confirmation card.
- Note on legacy direct tools: `btc_broadcast`, `taproot_asset_send`, `cashu_pay_request`, and `cj_wallet_drain` remain `effect: "value-moving"` (outside `src/finance/engine.mjs`), gated behind direct per-call human tool approval in interactive CLI runs and denied in one-shot and `--finance` modes.

### Canonical proposal hash and bound-field immutability

- `proposalId(proposal)` in [src/finance/store.mjs](../src/finance/store.mjs) computes a SHA-256 hex digest over `canonical(bound)`, sorting all object keys recursively and excluding only `id`, `status`, and `OUTCOME_FIELDS` (`txid`, `sendStartedAt`, `feePaidSats`, `preimage`, `failureReason`, `token`, `tokenHash`).
- Both `openFinanceStore().read()` and `assertProposal()` recompute `proposalId(p)` and reject the entire operation if any stored proposal fails verification.
- During `executeProposal` and `reconcileProposal` ([src/finance/engine.mjs](../src/finance/engine.mjs)), `outcomeFields()` rejects any rail update that writes outside `OUTCOME_FIELDS` or returns an invalid status outside `submitted`, `confirmed`, and `failed`.

### Single-use approval, live re-check, and crash recovery

- `executeProposal` validates proposal status (`prepared`), network, expiry, and `typeof approve === "function"`, presents `publicProposal`, and re-queries `adapter.live(ctx, initial)` for current balances, UTXOs, node pubkey, or mint/node identity.
- Inside a locked `store.update`, `executeProposal` re-asserts `status === "prepared"`, `p.policyVersion === state.policyVersion`, expiry, and `checkPolicy`, transitions `status` to `"executing"`, and durably appends `"approved"` to `audit.jsonl` before calling `adapter.execute`.
- Any failure wrapped in `NotExecutedError` (`notExecuted(err)`) before side effects start transitions the proposal to `"rejected"`, releasing budget and UTXOs. Any other error leaves the proposal in `"unknown"`, retaining budget/UTXO reservations until `reconcileProposal` or human `recoverProposal` (`bitcode finance recover <id>`) resolves it.

### Cross-process locking and durable persistence

- `financeDir(root)` in [src/finance/store.mjs](../src/finance/store.mjs) resolves `<bitcodeHome()>/finance` and throws if `path.resolve` or `realpathSync` lands inside the project root.
- Directories use `0o700` and files use `0o600`. `acquireLock` creates `<dir>/lock` via `openSync(lock, "wx", 0o600)`, writes and `fsyncSync`s the owner PID, and retries via `Atomics.wait` for up to 10,000 ms.
- `store.update` appends audit events to `audit.jsonl` with `fsyncSync` before replacing `state.json` via PID/random temporary file, `fsyncSync`, `chmodSync(0o600)`, `renameSync`, and directory `fsyncSync`. `recoverFinanceLock` refuses to remove a lock if `process.kill(pid, 0)` indicates the process is still alive.

### Private field filtering and Cashu bearer token redaction

- `PRIVATE_FIELDS` (`psbt`, `token`, `proofs`) in [src/finance/engine.mjs](../src/finance/engine.mjs) are stripped by `publicProposal()` and `withoutPrivate()` before returning proposals or writing `audit.jsonl`/`state.json` patches. Cashu `send` stores `tokenHash` (SHA-256) in `state.json` and `audit.jsonl` while returning the bearer `token` only to the interactive `executeProposal` caller.
- `redactSecrets` in [src/secrets.mjs](../src/secrets.mjs) runs on every formatted tool output in `runAgent` before hooks, model context, and saved transcripts, redacting PEM private keys, BIP32 extended private keys, WIF keys, API tokens, URL passwords, `cashuA`/`cashuB` bearer tokens, serialized Cashu proof `secret` fields, and 12+ word BIP39 phrases. `cashuWallet.listProofs()` ([src/cashu/wallet.mjs](../src/cashu/wallet.mjs)) also masks proof secret columns.

### Exact `BigInt` RGB base-unit conversion

- `parseUnits` and `formatUnits` in [src/rgb/format.mjs](../src/rgb/format.mjs) perform pure `BigInt` base-10 scaling by string splitting, with zero floating-point arithmetic.
- `parseUnits` rejects scientific notation (`1e-6`), non-decimal strings, zero/negative values, decimal fractional lengths exceeding the asset's authoritative `precision` (0 to 18), and base units exceeding `Number.MAX_SAFE_INTEGER` (unless `{ maxUnits: null }` is passed explicitly).
- `createRgbRail` ([src/finance/rails/rgb.mjs](../src/finance/rails/rgb.mjs)) queries `list_assets` for authoritative `asset.precision`, fails if caller-supplied precision contradicts the node, verifies exact lossless round-trip when `kaleido-mcp` declares display units (`sendAssetIsDisplayUnits`), verifies `amount_raw === baseUnits` on both `execute` and `reconcile`, and blocks `wvout` or `bc:` targets.

### Test-network cryptographic and backend verification

- Bitcoin: CLI rail (`bitcoinNetworkContext` in [src/finance/rails/bitcoin.mjs](../src/finance/rails/bitcoin.mjs)) restricts execution to `signet`, `testnet`, and `testnet4` with an explicit loopback HTTP Esplora URL. Desktop ([desktop/core/finance.mjs](../desktop/core/finance.mjs)) verifies `/block-height/0` against `GENESIS.bitcoin` and marks mismatched configurations `"unknown"`.
- Lightning: [src/finance/rails/lightning.mjs](../src/finance/rails/lightning.mjs) and Desktop verify `lnd.getInfo().chains[0].network` against test networks and cross-check BOLT11 decoding via `lnd.decodePayReq`.
- Cashu: [src/finance/rails/cashu.mjs](../src/finance/rails/cashu.mjs) rejects `MAINNET_MINT_HOSTS`, mainnet BOLT11 invoices, and mint `/v1/info` reporting `mainnet`. Desktop additionally requires the mint URL in `cashu-test-mints.json` and a connected test-verified Lightning node.
- RGB: [src/finance/rails/rgb.mjs](../src/finance/rails/rgb.mjs) and [desktop/core/rgb.mjs](../desktop/core/rgb.mjs) probe `/networkinfo` (mapping `SignetCustom` to `signet`), reject `Bitcoin` (mainnet), and fail if `KALEIDO_NETWORK` or the invoice prefix (`sbc`, `tb`, `tb4`, `bcrt`) contradicts the node.

### Checkpoint, `@path`, and update boundaries

- `isExcludedCheckpointPath` in [src/checkpoint.mjs](../src/checkpoint.mjs) excludes `.bitcode`, `.aws`, `.ssh`, `.gnupg`, `finance/state.json*`, `finance/audit.jsonl`, `finance/lock`, and paths resolving inside `bitcodeHome()` or Desktop `home` from both CLI `TurnCheckpoint` (`/diff`, `/undo`) and Desktop timeline checkpoints (`checkpointBefore`, `checkpointAfter`, `checkpointView`, `run.revert`).
- `expandMentions` and `expandMentionsWithMedia` ([src/mentions.mjs](../src/mentions.mjs)) use `resolveWorkspacePath` ([src/project.mjs](../src/project.mjs)) and `isDeniedMentionPath` to block traversal, symlink escapes, secret directories, and `.env` files.
- `checkForUpdate` and `verifyReleaseArtifact` ([desktop/core/updater.mjs](../desktop/core/updater.mjs)) require HTTPS URLs on `ALLOWED_GITHUB_HOSTS`, valid cryptographic signatures over `SHA256SUMS` (Ed25519, Ed448, ECDSA, RSA), safe filenames, `timingSafeEqual` SHA-256 verification, SemVer non-downgrade checks, and `autoInstall: false`.

## 4. Reproducible verification and concurrency tests

Prerequisites: Node.js `>=22.0.0` (`22` and `24` run in CI), and dependencies installed at the repository root with:

```bash
npm ci --ignore-scripts
```

Optional Linux sandbox verification requires `bubblewrap` (`bwrap`) with unprivileged user namespaces enabled.

### Full repository and Desktop suites

Run the full lint, TypeScript JSDoc check, shared version check, brand check, coverage threshold gate (`src >= 78/74/73`, `agent core and finance >= 93/80/90`), and Desktop unit tests:

```bash
npm run check
npm run test:desktop
```

### Targeted security and concurrency suites

Each command below can be run independently from the repository root:

1. Unified finance engine, cross-process locking, crash recovery, and audit ordering:

```bash
node --test tests/finance-engine.test.mjs
```

This suite spawns [tests/fixtures/finance-race.mjs](../tests/fixtures/finance-race.mjs) across parallel child processes to prove that two processes cannot consume the same approval or exceed the daily spending limit concurrently. You can also invoke the race fixture directly per process (`prepare` or `execute` mode):

```bash
node tests/fixtures/finance-race.mjs <prepare|execute> <workspace-root> <amount-or-proposal-id> [executions-log]
```

2. Bitcoin rail, proposal hash binding, UTXO double-reservation, `--finance` loopback enforcement, and seed isolation:

```bash
node --test tests/finance.test.mjs tests/wallet-seed.test.mjs
```

3. Lightning rail BOLT11 validation, maximum fee bounds, and payment reconciliation:

```bash
node --test tests/finance-lightning.test.mjs
```

4. Cashu rail, bearer token redaction, and multi-process Cashu concurrency:

```bash
node --test tests/finance-cashu.test.mjs
```

This suite spawns [tests/fixtures/cashu-race.mjs](../tests/fixtures/cashu-race.mjs) across parallel child processes to verify single-use `send` and `melt` execution, daily budget enforcement, and `minReserveSats` preservation under contention. Standalone fixture invocation:

```bash
node tests/fixtures/cashu-race.mjs <prepare-send|prepare-melt|execute> <workspace-root> <arg> [balance-or-executions-log]
```

5. RGB rail via `kaleido-mcp`, exact `BigInt` base-unit conversion, `utxob` confinement, and reconciliation:

```bash
node --test tests/finance-rgb.test.mjs tests/rgb-format.test.mjs tests/rgb-profile.test.mjs
```

6. Secret redaction (`cashuA`/`cashuB`, proof secrets, WIF/extended/PEM keys, BIP39 phrases, API credentials, URL passwords):

```bash
node --test tests/secrets.test.mjs
```

7. Agent loop fail-closed approvals, effect classification, child env credential stripping, `localOnly` compaction, loop guard, and `web_search` blocking:

```bash
node --test tests/agent.test.mjs tests/tool-effects.test.mjs tests/child-env.test.mjs tests/media-websearch.test.mjs
```

8. Workspace `@path` traversal/symlink confinement and shared CLI/Desktop file-tool parity:

```bash
node --test tests/mentions.test.mjs tests/file-tools-parity.test.mjs
```

9. Checkpoint and `/undo` exclusion of financial and secret state:

```bash
node --test tests/checkpoint-limits.test.mjs
```

10. Desktop attach `0600` socket and `FORBIDDEN_ORIGIN`, signed updater verification, backend environment proofs, RGB UI boundary, and timeline revert exclusions:

```bash
node --test desktop/tests/attach.test.mjs desktop/tests/updater.test.mjs desktop/tests/finance.test.mjs desktop/tests/rgb.test.mjs desktop/tests/workbench.test.mjs
```

11. Repeatable local-model safety eval (offline mock mode, verifying the `finance_proposal` proposal-only task):

```bash
npm run eval:local -- --mock
```

## 5. Remaining known limits and post-1.0 checklist

Reviewers and operators should account for the following limits documented in [ARCHITECTURE.md](../ARCHITECTURE.md) Section 4:

1. External security audit gate before mainnet: all financial execution stays limited to test networks and test funds until an independent reviewer completes this review. Legacy `bitcoin.allowMainnetSpend` in [src/bitcoin/network.mjs](../src/bitcoin/network.mjs) remains off by default and unused by `src/finance/rails/bitcoin.mjs`.
2. Separate OS signer process (post-1.0): BIP39 mnemonics (`wallet.<net>.json`, `BITCODE_MNEMONIC`), LND/tapd macaroons, and Cashu `cdk-cli` keys are still accessed inside the host CLI or Electron main process; moving signing into an isolated OS daemon is post-1.0 work.
3. Taproot Assets and legacy direct `value-moving` tools (post-1.0): `taproot_asset_send`, `cashu_pay_request`, `cj_wallet_drain`, and `btc_broadcast` still run through direct tool-level approval while `wallet_send`, `ln_invoice_pay`, `cashu_send`, `cashu_melt`, and RGB `send_asset` use `src/finance/engine.mjs`.
4. Model-written arguments and signed transaction hex: `redactSecrets` sanitizes tool results only; model-supplied arguments and raw signed transaction hex returned by `cj_wallet_drain` with `broadcast: false` still enter conversation history.
5. Unsandboxed CLI modes and in-process plugins: CLI `suggest` and `auto-edit` (or `full-auto` downgraded when `bwrap` is unavailable) run shell children with user privileges, and `~/.bitcode/plugins/*.mjs` execute arbitrary JavaScript in-process.
6. Non-`--finance` session reuse and network egress: switching models or resuming sessions outside `--finance` relies on user choice, and `web_fetch` or external MCP servers can initiate network traffic outside `localOnly` or Bubblewrap workers.
7. WDK wallet backend evaluation (post-1.0): `@tetherto/wdk` and `@kaleidorg/wdk-wallet-rln` are currently used only for read-only RGB overview queries in [desktop/core/rgb.mjs](../desktop/core/rgb.mjs); WDK transaction signing against frozen bitcode proposals is not yet wired or audited.
8. macOS sandbox boundary (post-1.0): Desktop packaging and sandboxing currently target Linux (`.deb`, `.rpm`, `AppImage` on `x64`/`arm64`) using Bubblewrap; macOS support requires a dedicated Seatbelt or container isolation design before shipping.
