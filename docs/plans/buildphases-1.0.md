# BuildPhases: upgrade bitcode 1.0 con subagent e selezione LLM

Aggiornato al 06/12/2026. Base di riferimento: [main-update.md](main-update.md) e sezione 4 di [ARCHITECTURE.md](../../ARCHITECTURE.md).
Branch di partenza: `feat/unified-finance-engine` (`0f8f697`), impilato sopra `fix/agent-safety-boundary` (`940844a`), sopra `chore/quality-baseline` (`2a1caf5`), sopra `main` (`ba60ed6`).

## /goal

Prompt pronto da incollare in chat per eseguire tutto il percorso automatizzabile fino alla release candidate `1.0.0-rc.1`, fermandosi sui soli punti che richiedono ok umano o revisione esterna:

```text
/goal Completare l'upgrade bitcode 1.0 seguendo docs/plans/buildphases-1.0.md dalla Wave A alla Wave D, coordinando i subagent nei tier LLM e nei workspace isolati indicati nel piano. Il lavoro è finito quando: (1) Phase 2b (rail Cashu) e Phase 2c (rail RGB via kaleido-mcp con conversione in unità base lato bitcode) passano dal motore finanziario unico con test di concorrenza, redazione token bearer e review card; (2) Phase 3 aggiunge auto-compattazione con salvataggio sessione, prompt caching Anthropic con contatore token in cache, registro capacità modelli, input immagini CLI e web_search bloccato in modalità finanziaria/locale; (3) Phase 4 spezza src/cli.mjs, desktop/core/controller.mjs e src/tui/app.mjs sotto le 600 righe per file e condivide un solo registro di strumenti file tra CLI e Desktop worker con suite di test comune; (4) Phase 5 esclude stato finanziario e .bitcode dai checkpoint/undo, aggiunge attach CLI-Desktop, packaging .deb/.rpm/AppImage e controllo aggiornamenti verificato con checksum e firma; (5) Phase 6 aggiunge il rilevamento anti-loop in src/agent.mjs e la suite ripetibile di valutazione modelli locali (QVAC/Ollama/LM Studio) eseguibile anche in modalità mock; (6) Phase 7 aggiorna ARCHITECTURE.md, docs/reference.md, README.md, README.it.md, CHANGELOG.md, docs/releases/1.0.md e il sito, lasciando attivo l'avviso "solo fondi di test" in attesa della revisione esterna; (7) npm run check, npm run test:desktop, npm run build:desktop, npm run test:package e npm run test:site sono tutti verdi su albero pulito con commit atomici Conventional Commits e riepilogo pronto per l'ok di Edi prima di push, PR verso main e tag v1.0.0. Documento guida: docs/plans/buildphases-1.0.md
```

Se preferisci lanciare il lavoro una wave alla volta invece di una sola corsa lunga, sostituisci l'ambito nel comando sopra con una singola wave (per esempio: "eseguire solo Wave A di docs/plans/buildphases-1.0.md").

## Stato di partenza reale (06/12/2026)

| Fase | Branch | Commit / stato | Cosa manca |
| --- | --- | --- | --- |
| Fase 0: qualità e baseline | `chore/quality-baseline` | Completata (`2a1caf5`) | Merge in `main` a fine verifica |
| Fase 1: confine sicurezza agente | `fix/agent-safety-boundary` | Completata (`940844a`) | Verifica chiusura riga checkpoint in Fase 5 |
| Fase 2a: motore unico + BTC + LN | `feat/unified-finance-engine` | Completata (`0f8f697`) | Rail Cashu (2b) e rail RGB (2c) |
| Fase 2b: rail Cashu | `feat/finance-cashu-rail` | Da iniziare | Adattatore, redazione token, test concorrenza |
| Fase 2c: rail RGB | `feat/finance-rgb-rail` | Da iniziare | Adattatore kaleido-mcp, unità base, Desktop card |
| Fase 3: loop agente e provider | `feat/agent-loop-upgrade` | Da iniziare | Auto-compact, caching, registry, immagini, web_search |
| Fase 4: refactoring nucleo | `refactor/shared-core` | Da iniziare | Split file > 600 righe, file tools condivisi |
| Fase 5: Desktop e distribuzione | `feat/desktop-distribution` | Da iniziare | Checkpoint sicuri, attach, AppImage/rpm, updater |
| Fase 6: eval modelli locali | `feat/local-model-evals` | Da iniziare | Anti-loop agente, suite eval QVAC/Ollama/LM Studio |
| Fase 7: docs e release 1.0 | `release/1.0` | Da iniziare | Riscrittura docs, audit pack, RC e ok release |

Nota su `src/agent.mjs`: l'esecuzione concorrente delle chiamate `read` nello stesso turno esiste già (`flush` con `Promise.all(reads)` a riga 209). In Phase 3 va verificata sui casi limite e coperta da test dedicati, senza riscriverla.

## Strategia subagent e selezione LLM per task

Ogni subagent usa il modello minimo adeguato al rischio del task, così i compiti di sicurezza finanziaria e concorrenza hanno il massimo ragionamento mentre test, inventari e sincronizzazioni documentali girano veloci e a basso costo.

| Tier LLM (`Model`) | Tipo (`TypeName`) | Workspace | Quando usarlo | Task assegnati nel piano |
| --- | --- | --- | --- | --- |
| `pro` | `self` | `branch` | Confini di sicurezza, rail finanziari, concorrenza tra processi, refactoring architetturale condiviso, riscrittura `ARCHITECTURE.md` | Rail Cashu, rail RGB, auto-compact e caching in `agent.mjs`/`providers.mjs`, split `controller.mjs` e file tools condivisi, checkpoint/attach, anti-loop, audit pack |
| `flash` | `self` | `branch` | Moduli ben delimitati, UI/packaging, harness di test ed eval, split meccanico di file già mappati | Test concorrenza/unità per Cashu e RGB, `model-catalog.mjs`, `@immagine` e `web_search`, split `cli.mjs` e `mentions.mjs`, packaging AppImage/rpm e updater, suite eval |
| `flash_lite` | `research` o `self` | `inherit` (sola lettura) o `branch` (doc/mock) | Censimenti di codice in sola lettura, mock deterministici, aggiornamento README/CHANGELOG/sito, controlli ripetitivi | Scout dipendenze pre-Fase 4, fixture mock per eval, sync `README.md`/`README.it.md`/`CHANGELOG.md`/`site/` |
| `inherit` (coordinatore) | agente principale | workspace principale | Pianificazione wave, merge/rebase dei branch dei subagent, risoluzione conflitti, gate finali e aggiornamento stato | Unica autorità che integra i branch, esegue `npm run check` e `npm run test:desktop`, aggiorna `docs/plans/buildphases-1.0.md` e `docs/releases/1.0.md` |

Regole di coordinamento tra subagent:

1. Nessun subagent che scrive codice condivide il workspace con un altro scrittore: ogni subagent con strumenti di scrittura gira in `workspace: "branch"`.
2. I subagent di ricognizione e verifica usano `TypeName: "research"` e `Workspace: "inherit"`, così non modificano file.
3. Ogni subagent di implementazione restituisce al coordinatore: percorso del branch/diff, lista file toccati, output dei test mirati eseguiti nel proprio branch ed eventuali rischi o edge case aperti.
4. Il coordinatore integra i risultati di una wave in ordine deterministico, risolve eventuali conflitti su file condivisi (`src/finance/rails/index.mjs`, `tsconfig.json`, `ARCHITECTURE.md`, `package.json`), esegue la suite completa e committa in formato Conventional Commits prima di aprire la wave successiva.
5. Per le wave con più di 3 subagent indipendenti si può orchestrare la singola wave anche con `run_workflow` (`phase`, `parallel`, `pipeline`, `agent(..., model=..., workspace="branch")`), lasciando al coordinatore la fase di integrazione e verifica.

## Ordine delle wave e parallelismo

```mermaid
flowchart LR
    PRE["Pre-check F0-2a"] --> W2B["Wave A: Phase 2b Cashu"]
    PRE --> W2C["Wave A: Phase 2c RGB"]
    PRE --> W3["Wave A: Phase 3 Agent Loop"]
    W2B --> MERGEA["Merge Wave A + Check"]
    W2C --> MERGEA
    W3 --> MERGEA
    MERGEA --> W4["Wave B: Phase 4 Shared Core Refactor"]
    W4 --> W5["Wave C: Phase 5 Desktop e Distribuzione"]
    W4 --> W6["Wave C: Phase 6 Eval Modelli Locali"]
    W5 --> MERGEC["Merge Wave C + Check"]
    W6 --> MERGEC
    MERGEC --> W7["Wave D: Phase 7 Docs, Audit Pack e RC 1.0"]
    W7 --> HUMAN["Gate Umano: Audit Esterno + Ok Edi"]
```

## Pre-check (baseline Fasi 0, 1, 2a)

Prima di lanciare la Wave A, il coordinatore verifica la baseline corrente su `feat/unified-finance-engine` (`0f8f697`):

1. `git status` pulito.
2. `npm run check` verde (lint, `tsc -p tsconfig.json`, versione condivisa, brand, coverage con soglie `src >= 78/74/73` e `agent core and finance >= 93/80/90`).
3. `npm run test:desktop` verde.
4. Creare `docs/releases/1.0.md` con la tabella delle prove verificate (riempita progressivamente a ogni wave).

## Wave A (parallela): Phase 2b, Phase 2c e Phase 3

Queste tre fasi lavorano su sottosistemi separati e partono tutte dalla stessa base verificata (`feat/unified-finance-engine`). I soli file con possibile sovrapposizione al merge sono `src/finance/rails/index.mjs`, `ARCHITECTURE.md` e `tsconfig.json`, gestiti dal coordinatore in chiusura di Wave A.

### Phase 2b: rail Cashu nel motore finanziario

Branch: `feat/finance-cashu-rail`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| A1 | `Cashu Rail Engineer` | `self` | `pro` | `branch` | `src/finance/rails/cashu.mjs`, `src/finance/rails/index.mjs`, `src/cashu/tools.mjs`, `src/secrets.mjs`, `desktop/core/finance.mjs` |
| A2 | `Cashu Test Engineer` | `self` | `flash` | `branch` | `tests/finance-cashu.test.mjs`, `tests/finance-engine.test.mjs`, `tests/secrets.test.mjs` |

Attività:

1. Implementare `createCashuRail` in `src/finance/rails/cashu.mjs` con la stessa interfaccia `RailAdapter` di `src/finance/engine.mjs` (`context`, `intent`, `prepare`, `conflicts`, `live`, `reference`, `execute`, `reconcile`) per sia `send` (emissione token ecash) sia `melt` (pagamento BOLT11 tramite mint).
2. Convertire `cashu_send` e `cashu_melt` in `src/cashu/tools.mjs` in soli preparatori di proposta. L'esecuzione passa solo da `bitcode finance execute` o dalla review card del Desktop.
3. Applicare redazione completa dei token bearer (`cashuA...`, `cashuB...`, proof serializzati) in `src/secrets.mjs` prima che entrino in sessioni, hook, audit o cronologia del modello, chiudendo la parte Cashu della riga 5 in `ARCHITECTURE.md` sez. 4.
4. Aggiungere `src/finance/rails/cashu.mjs` al typecheck (`tsconfig.json` già include `src/finance/rails/*.mjs`) e verificare che la copertura del gruppo `agent core and finance` resti sopra le soglie (93% righe, 80% branch, 90% funzioni).
5. Scrivere test di concorrenza multi-processo anche per proposte Cashu (doppia esecuzione e sforamento budget giornaliero bloccati dal lock dello store).

Gate di uscita Phase 2b:
- `npm run check` verde (copertura sopra soglia).
- Test specifici Cashu e redazione token bearer verdi.
- Nessuna esecuzione diretta di `w.send` o `w.melt` da parte degli strumenti esposti al modello.

### Phase 2c: rail RGB (via kaleido-mcp) nel motore finanziario

Branch: `feat/finance-rgb-rail`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| A3 | `RGB Rail Engineer` | `self` | `pro` | `branch` | `src/finance/rails/rgb.mjs`, `src/finance/rails/index.mjs`, `src/rgb/format.mjs`, `src/rgb/tools.mjs`, `desktop/core/rgb.mjs`, `desktop/core/finance.mjs` |
| A4 | `RGB Test Engineer` | `self` | `flash` | `branch` | `tests/finance-rgb.test.mjs`, `tests/rgb-format.test.mjs`, `desktop/tests/rgb.test.mjs` |

Attività:

1. Implementare `createRgbRail` in `src/finance/rails/rgb.mjs` adattato a `kaleido-mcp` e al formato di `src/rgb/format.mjs`.
2. Convertire gli importi in unità base direttamente nel codice di bitcode (validando precisione dell'asset, arrotondamenti non esatti e overflow), mai fidandosi di `kaleido-mcp` o del modello.
3. Trasformare `send_asset` in `src/rgb/tools.mjs` in solo preparatore di proposta vincolata ad `assetId`, importo in unità base, destinatario, transport endpoint e scadenza. L'esecuzione passa solo da `bitcode finance execute` o dalla card di approvazione del Desktop.
4. Esporre i campi canonici della proposta RGB in `src/finance/review.mjs` e nella review card del Desktop così CLI e Desktop mostrano identici importo, ticker, unità base, destinatario ed endpoint.
5. Aggiungere test per conversione unità base, rifiuto di importi frazionari oltre la precisione dell'asset, rifiuto di asset sconosciuti, approvazione a uso singolo e riconciliazione tramite `refresh_transfers` / `list_transfers`.

Gate di uscita Phase 2c:
- `npm run check` e `npm run test:desktop` verdi.
- Test su unità base RGB, proposta canonica e riconciliazione verdi.
- Test manuale/simulato su testnet/signet documentato in `docs/releases/1.0.md`.

### Phase 3: loop dell'agente, provider e capacità

Branch: `feat/agent-loop-upgrade`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| A5 | `Agent Loop & Caching Engineer` | `self` | `pro` | `branch` | `src/agent.mjs`, `src/providers.mjs`, `src/context.mjs`, `src/session.mjs`, `src/work-meter.mjs` |
| A6 | `Model Registry Engineer` | `self` | `flash` | `branch` | `src/model-catalog.mjs`, `src/diagnostics.mjs`, `src/cli-pickers.mjs` |
| A7 | `CLI Media & Web Search Engineer` | `self` | `flash` | `branch` | `src/mentions.mjs`, `src/tools.mjs`, `src/workspace-tools.mjs`, `src/tui/` |
| A8 | `Loop & Provider Test Engineer` | `self` | `flash` | `branch` | `tests/agent.test.mjs`, `tests/providers.test.mjs`, `tests/model-catalog.test.mjs`, `tests/tools.test.mjs` |

Attività:

1. Compattazione automatica in `src/agent.mjs`: prima di chiamare il modello, stimare o leggere i token rispetto alla finestra del modello dal registro capacità; al superamento della soglia configurabile, salvare la sessione su disco (`onCheckpoint`), chiamare `compactContext` (`src/context.mjs:54`) preservando coppie tool call/risultato e tutte le restrizioni local-only/finanziarie.
2. Prompt caching in `src/providers.mjs`: per Anthropic applicare `cache_control: { type: "ephemeral" }` su system prompt, definizioni degli strumenti e prefisso stabile della conversazione; leggere `cache_read_input_tokens` e `cache_creation_input_tokens` (e i campi equivalenti OpenAI/Responses `cached_tokens`) e mostrarli nel contatore di utilizzo (`work-meter.mjs` / TUI / Desktop).
3. Verificare e coprire con test la concorrenza delle chiamate `read` già presente in `src/agent.mjs:209` (ordine dei risultati preservato, barriera stretta prima di qualsiasi strumento non `read`).
4. Registro modelli in `src/model-catalog.mjs`: aggiungere metadati di finestra contesto e capacità (`tools`, `images`, `reasoning`, `caching`) per provider noti e locali, usati da `/models`, auto-compattazione e `bitcode doctor`.
5. Input immagine nella CLI (`@immagine.png`, `@foto.jpg`, `@screen.webp` e incolla da clipboard dove supportato) convertito in blocchi multimodali per i provider con capacità `images: true`, con errore chiaro se il modello attivo non supporta immagini.
6. Strumento `web_search` opzionale (`effect: "read"`), configurabile e disattivato di default nelle sessioni `--finance` e in modalità solo locale (`local-only`).
7. Misurare con test di replay su una sessione lunga di riferimento i token in ingresso prima e dopo il prompt caching e registrare i numeri in `docs/releases/1.0.md`.

Gate di uscita Phase 3:
- `npm run check` e `npm run test:desktop` verdi.
- Test che verificano `cache_control` nelle richieste Anthropic, auto-compattazione senza perdita di coppie tool call/risultato, blocco di `web_search` in `--finance`/local-only e validazione immagini per modello.

### Integrazione di chiusura Wave A (coordinatore)

1. Unire `feat/finance-cashu-rail`, `feat/finance-rgb-rail` e `feat/agent-loop-upgrade` su un branch integrato (o impilati in sequenza pulita).
2. Aggiornare `ARCHITECTURE.md` sezione 4 con lo stato delle righe chiuse in Wave A.
3. Eseguire `npm run check` e `npm run test:desktop`.
4. Aggiornare la sezione stato in fondo a questo file e registrare le prove in `docs/releases/1.0.md`.

## Wave B (sequenziale dopo Wave A): Phase 4 refactoring del nucleo condiviso

Branch: `refactor/shared-core`. Si esegue dopo Wave A per evitare di rifare due volte le modifiche su `src/cli.mjs`, `desktop/core/controller.mjs` e `src/mentions.mjs`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| B0 | `Codebase Boundary Scout` | `research` | `flash_lite` | `inherit` | Mappa export/import di `src/cli.mjs` (1478 righe), `desktop/core/controller.mjs` (977), `src/tui/app.mjs` (876), `desktop/worker.mjs` e `src/mentions.mjs` |
| B1 | `CLI & Mentions Modularizer` | `self` | `flash` | `branch` | `src/cli.mjs` -> `src/commands/*.mjs` + dispatcher; `src/mentions.mjs` unificato con `src/project.mjs` |
| B2 | `Desktop & Shared File Tools Refactorer` | `self` | `pro` | `branch` | `desktop/core/controller.mjs` -> moduli per area (`runs`, `approvals`, `projects`, `finance`); registro strumenti file unico tra `src/tools.mjs` e `desktop/worker.mjs`; split `src/tui/app.mjs` |
| B3 | `Shared Tools Parity Verifier` | `self` | `flash` | `branch` | Suite di test unica degli strumenti file contro CLI e Desktop worker + check automatico limite 600 righe in `scripts/lint.mjs` (o test dedicato) |

Attività:

1. B0 produce prima la mappa esatta delle dipendenze e degli export pubblici da non rompere (nessun file modificato).
2. B1 spezza `src/cli.mjs` in comandi modulari sotto `src/commands/<nome>.mjs` lasciando `src/cli.mjs` come dispatcher snello, e unifica la lettura file di `@path` in `src/mentions.mjs` con gli stessi controlli di confine di `src/project.mjs` (inclusi file negati e symlink fuori workspace).
3. B2 spezza `desktop/core/controller.mjs` per area (`runs`, `approvals`, `projects`, `finance`), estrae un solo registro di strumenti file (`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `glob`) parametrizzato sul confine dei percorsi e sul callback di lease/approvazione usato sia da CLI sia da `desktop/worker.mjs`, e spezza `src/tui/app.mjs` in moduli sotto le 600 righe.
4. B3 crea la suite di parità CLI/Desktop worker e aggiunge un controllo automatico che segnala qualsiasi file sorgente sopra le 600 righe in `src/` e `desktop/core/`.

Gate di uscita Phase 4:
- Nessun file sorgente in `src/` e `desktop/core/` sopra le 600 righe.
- `npm run check` e `npm run test:desktop` verdi senza regressioni sui test esistenti.
- La stessa suite di test degli strumenti file gira contro entrambi i runtime (CLI e Desktop worker).

## Wave C (parallela dopo Wave B): Phase 5 e Phase 6

Phase 5 tocca Desktop, checkpoint e packaging; Phase 6 tocca anti-loop in `src/agent.mjs`, eval locali e `doctor`/`/models`. I due branch sono indipendenti.

### Phase 5: Desktop, checkpoint sicuri e distribuzione

Branch: `feat/desktop-distribution`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| C1 | `Checkpoint & Attach Engineer` | `self` | `pro` | `branch` | `src/checkpoint.mjs`, `desktop/core/` (checkpoint/undo + socket attach), `src/commands/` (comando attach CLI) |
| C2 | `Packaging & Updater Engineer` | `self` | `flash` | `branch` | `desktop/package.json`, `.github/workflows/node-release.yml`, modulo updater con verifica checksum e firma, `scripts/node/package-check.mjs`, nota macOS post-1.0 |
| C3 | `Desktop Distribution Verifier` | `self` | `flash` | `branch` | `tests/checkpoint-limits.test.mjs` (esclusione stato finanziario), test attach CLI-Desktop, test updater (firma valida vs corrotta/manomessa) |

Attività:

1. Escludere `.bitcode`, lo stato finanziario (`finance/`), wallet e credenziali dagli snapshot di `src/checkpoint.mjs` (chiudendo la riga 10 di `ARCHITECTURE.md` sez. 4). Allineare checkpoint e undo nel Desktop con la stessa regola, così un rollback di codice non riporta indietro approvazioni né budget di spesa.
2. Implementare il socket Unix (con permessi owner-only `0600`) per fare attach dalla CLI a una sessione attiva del Desktop.
3. Estendere `desktop/package.json` e `.github/workflows/node-release.yml` per costruire `.deb`, `.rpm` e `AppImage` su `amd64` e `arm64`, aggiornando `scripts/node/package-check.mjs` per verificarli.
4. Implementare il controllo aggiornamenti del Desktop contro le release GitHub firmate: scarica manifesto + checksum + firma, verifica crittograficamente prima di proporre l'installazione, richiede conferma esplicita dell'utente e rifiuta qualsiasi artefatto non verificato.
5. Documentare in `docs/releases/1.0.md` la valutazione macOS come obiettivo post-1.0 (assenza di Bubblewrap e necessità di un design dedicato per il confine sandbox).

Gate di uscita Phase 5:
- `npm run check`, `npm run build:desktop`, `npm run test:desktop`, `npm run test:package` verdi.
- Test dimostrano che `/undo` non ripristina mai stato finanziario né budget, che l'updater rifiuta checksum/firma non validi e che l'attach CLI-Desktop rispetta i permessi del socket.
- Build locale `.deb`/AppImage verificata (verifica completa Ubuntu/Fedora x64/arm64 affidata ai job CI di `.github/workflows/node-release.yml`).

### Phase 6: modelli locali affidabili e anti-loop

Branch: `feat/local-model-evals`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| C4 | `Loop Guard Engineer` | `self` | `pro` | `branch` | `src/agent.mjs`, `tests/agent.test.mjs` |
| C5 | `Local Eval Harness Engineer` | `self` | `flash` | `branch` | `scripts/evals/local-models.mjs`, `package.json` (`eval:local`), `docs/local-model-evals.md`, integrazione suggerimenti in `src/diagnostics.mjs` e `/models` |
| C6 | `Eval Mock & Fixture Engineer` | `self` | `flash_lite` | `branch` | `tests/local-evals.test.mjs` (esecuzione deterministica della suite senza server locale attivo) |

Attività:

1. Aggiungere in `src/agent.mjs` il rilevamento dei loop dei modelli piccoli: se lo stesso strumento viene chiamato con argomenti identici (o in un ciclo corto A-B-A-B) oltre una soglia configurabile senza progresso, fermare la run con un messaggio chiaro invece di consumare l'intero `maxTotalToolCalls`.
2. Creare `scripts/evals/local-models.mjs` (`npm run eval:local`) per valutare in modo ripetibile QVAC, Ollama e LM Studio su 4 casi: chiamate di strumenti ben formate, uscita da loop, rispetto rigoroso dello schema argomenti, compito di coding breve e preparazione di una proposta finanziaria senza esecuzione diretta.
3. Salvare il formato risultati in `docs/local-model-evals.md` (con punteggi per modello e fascia RAM/VRAM) e usarlo in `bitcode doctor` e `/models` per consigliare modelli adatti all'hardware della macchina.
4. Fornire una modalità `--mock` testata in CI per verificare il runner e il generatore di report senza dipendere da pesi locali installati.

Gate di uscita Phase 6:
- `npm run eval:local -- --mock` produce un report confrontabile senza errori (più run reale se sulla macchina è attivo Ollama, LM Studio o QVAC).
- `npm run check` verde, inclusi test sul rilevatore anti-loop in `tests/agent.test.mjs`.

### Integrazione di chiusura Wave C (coordinatore)

1. Unire `feat/desktop-distribution` e `feat/local-model-evals` sopra il branch di Wave B.
2. Verificare `npm run check`, `npm run build:desktop`, `npm run test:desktop` e `npm run test:package`.
3. Aggiornare `ARCHITECTURE.md` sez. 4 (riga checkpoint chiusa) e `docs/releases/1.0.md`.

## Wave D (chiusura): Phase 7 documentazione, audit pack e RC 1.0

Branch: `release/1.0`.

| Subagent | Role | TypeName | Model | Workspace | Scope |
| --- | --- | --- | --- | --- | --- |
| D1 | `Architecture & Audit Pack Writer` | `self` | `pro` | `branch` | `ARCHITECTURE.md`, `docs/security-audit-1.0.md` (pacchetto per revisore esterno) |
| D2 | `Docs & Site Syncer` | `self` | `flash_lite` | `branch` | `docs/reference.md`, `README.md`, `README.it.md`, `CHANGELOG.md`, `docs/releases/1.0.md`, `site/` |
| D3 | `Release Candidate Verifier` | `research` | `flash` | `inherit` | Verifica indipendente di tutti i gate, tabella `ARCHITECTURE.md` sez. 4, limite 600 righe, coerenza versioni |

Attività:

1. D1 riscrive `ARCHITECTURE.md` sullo stato reale del sistema dopo le Fasi 1-6 (tutte le righe della sezione 4 chiuse o documentate come limite noto) e prepara `docs/security-audit-1.0.md` con mappa delle superfici, invarianti del motore finanziario, comandi per riprodurre i test di concorrenza e lista dei limiti noti. L'avviso "solo fondi di test" resta attivo su ogni rail finché la revisione esterna non è conclusa.
2. D2 aggiorna `docs/reference.md`, `README.md`, `README.it.md`, `CHANGELOG.md`, `docs/releases/1.0.md` e rigenera il sito (`npm run build:site && npm run test:site`).
3. D3 esegue una verifica finale indipendente in sola lettura su tutti i criteri di uscita e produce il verdetto di chiusura per il coordinatore.
4. Il coordinatore prepara i commit finali in locale senza eseguire push, senza aprire PR e senza creare il tag `v1.0.0`, poi si ferma chiedendo l'ok di Edi.

Gate di uscita Phase 7 (pre-release):
- Tutte le 10 righe di `ARCHITECTURE.md` sezione 4 chiuse o documentate come limite noto.
- `npm run check`, `npm run build:desktop`, `npm run test:desktop`, `npm run test:package`, `npm run build:site`, `npm run test:site` tutti verdi.
- `docs/releases/1.0.md` contiene tutte le prove eseguite e i limiti noti.

## Gate umani e limiti fuori automazione

Queste attività restano fuori dal `/goal` automatico e richiedono intervento o ok esplicito di Edi:

1. Revisione di sicurezza esterna del confine finanziario (Fase 7): va fatta da una persona esterna al progetto prima di togliere l'avviso "solo fondi di test" o attivare mainnet.
2. Verifica pacchetti su sistemi Fedora e runner `arm64` remoti: il workflow GitHub Actions li esegue al push/PR; in locale su Linux `x64` si verificano `.deb`/AppImage e la configurazione del workflow.
3. Prove live con nodi/mint testnet esterni (es. mint Cashu testnet, nodo kaleido-mcp su signet) se non sono già avviati sulla macchina: la suite automatica copre il comportamento con test deterministici e harness, mentre le prove live vanno confermate con l'ambiente acceso.
4. Push dei branch, apertura/merge delle PR verso `main`, bump versione finale a `1.0.0`, tag `v1.0.0` e avvio della pubblicazione su GitHub Actions: solo dopo approvazione esplicita di Edi.

## Stato

### Stato al 06/12/2026 (Wave A-D completate, in attesa di gate umani)

- Wave A completata: `feat/finance-cashu-rail`, `feat/finance-rgb-rail`, `feat/agent-loop-upgrade` integrati e verificati (incluso replay prompt caching Anthropic a 6 turni: -72.5% costo token effettivo).
- Wave B completata: `refactor/shared-core` integrato senza conflitti (`src/cli.mjs` 182 righe, `desktop/core/controller.mjs` 130 righe, `src/tui/app.mjs` 234 righe, `src/file-tools.mjs` condiviso con suite di parità e test automatico limite 600 righe).
- Wave C completata: `feat/desktop-distribution` (esclusione stato finanziario dai checkpoint/undo, socket attach `0600` + `bitcode attach`, packaging `.deb`/`.rpm`/AppImage, updater verificato con checksum e firma) e `feat/local-model-evals` (loop guard in `src/agent.mjs`, suite `npm run eval:local`, raccomandazioni hardware in `doctor` e `/models`).
- Wave D completata su `release/1.0`: `ARCHITECTURE.md` riscritto sullo stato reale, `docs/security-audit-1.0.md` creato, `docs/reference.md`, `README.md`, `README.it.md`, `CHANGELOG.md`, `docs/releases/1.0.md` e `site/` sincronizzati e verificati con l'avviso "solo fondi di test" ancora attivo.
- Restano solo i gate umani: revisione esterna di sicurezza prima di mainnet, ok di Edi prima di `node scripts/version.mjs 1.0.0`, push, PR verso `main` e tag `v1.0.0`.
