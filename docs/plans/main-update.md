# Piano di sviluppo: main update di bitcode (1.0)

Stato di partenza: CLI 0.4.0, Desktop 0.3.0, commit `ba60ed6` su `main` (28 novembre 2026).
Obiettivo: arrivare a una release unica, bitcode 1.0, in cui CLI e Desktop condividono versione e
nucleo, e in cui le garanzie del percorso `bitcode finance` valgono per tutti gli strumenti che
muovono fondi, non solo per `--finance`.

## Da dove partiamo

Il progetto funziona e ha una buona base di test (46 file in `tests/`, 13 in `desktop/tests/`, CI
su Node 22 e 24, verifica nativa su x64 e arm64). I problemi che pesano di più sono quattro.

1. Il confine finanziario è completo solo nel percorso `bitcode finance`. La sezione 4 di
   `ARCHITECTURE.md` elenca sei problemi bloccanti e quattro ad alta priorità. Nel codice di oggi
   diversi sono ancora aperti:
   - `src/agent.mjs:158` chiede l'approvazione di uno strumento mutante solo se `hooks.approve`
     esiste; senza approvatore lo strumento parte.
   - `src/agent.mjs:153` riconosce i pagamenti con una regex di nomi scritta a mano, invece che dai
     metadati dello strumento.
   - `ln_invoice_create` è marcato `mutating: false` (`src/lightning/tools.mjs:72`) ma crea stato
     sul nodo.
   - `bitcoin_rpc` accetta qualsiasi metodo RPC (`src/bitcoin/tools.mjs:103`).
   - `wallet_create` riceve la mnemonica come argomento dello strumento
     (`src/bitcoin/tools.mjs:124`), quindi il seed passa dal contesto del modello.
   - Bitcoin, Lightning e Cashu fuori da `--finance` mantengono il vecchio flusso di approvazione,
     senza proposta, policy né audit.
2. Il loop dell'agente è indietro rispetto agli strumenti concorrenti. La compattazione del
   contesto è solo manuale (`/compact`), il provider Anthropic non usa il prompt caching
   (nessun `cache_control` in `src/`), la CLI non accetta immagini e manca uno strumento di
   ricerca web (c'è solo `web_fetch`).
3. Alcuni file sono cresciuti troppo: `src/cli.mjs` (1464 righe), `desktop/core/controller.mjs`
   (977), `src/tui/app.mjs` (876). CLI e worker del Desktop reimplementano parti degli stessi
   strumenti.
4. Il "lint" (`scripts/lint.mjs`) esegue solo `node --check`: niente controllo dei tipi, niente
   regole, niente copertura dei test.

Il Desktop esce solo come `.deb` Linux, senza aggiornamenti automatici.

## Regole che valgono in tutte le fasi

- Un branch per fase (o per sotto-fase se la fase è grande), commit atomici in formato
  Conventional Commits, PR verso `main`. Nessun commit diretto su `main`.
- Ogni fase si chiude solo quando `npm run check`, `npm run test:desktop` e i job CI sono verdi e
  i criteri di uscita sono verificati con prove reali, registrate in `docs/releases/1.0.md`.
- Solo reti di test (signet, testnet4, Mutinynet) per tutta la durata del lavoro.
- Nessuna nuova dipendenza runtime senza motivo scritto nella PR. Le dipendenze di sviluppo
  (TypeScript per il controllo dei tipi) sono ammesse.

## Fase 0: fondamenta e strumenti di qualità

Branch: `chore/quality-baseline`. Dimensione: S.

Lavori:
- Controllo dei tipi senza riscrivere in TypeScript: `// @ts-check` e JSDoc sui moduli del nucleo
  (`agent.mjs`, `providers.mjs`, `tools.mjs`, `finance/`), `tsc --noEmit` come dev dependency e
  script `npm run typecheck`.
- Copertura dei test con `node --test --experimental-test-coverage`, con una soglia minima sul
  nucleo e sui moduli finanziari, pubblicata come artefatto CI.
- Allineare le versioni: un solo numero per CLI e Desktop, letto da un file condiviso, con un test
  che fallisce se divergono.
- Aggiornare `ARCHITECTURE.md` sezione 4 con una colonna di stato (aperto, chiuso, commit) così le
  fasi successive hanno una lista da spuntare.

Criteri di uscita: `npm run check` include typecheck e copertura; la CI fallisce sotto soglia; le
versioni dei due pacchetti coincidono.

## Fase 1: confine di sicurezza nel loop dell'agente

Branch: `fix/agent-safety-boundary`. Dimensione: M. Dipende dalla fase 0.

Lavori:
- Fail closed: uno strumento mutante senza approvatore attendibile viene rifiutato
  (`src/agent.mjs:158`). Gli strumenti finanziari richiedono l'approvatore anche in `--yolo`.
- Metadati centrali al posto della regex: ogni strumento dichiara una classe (`read`,
  `local-write`, `node-state`, `value-moving`) e il loop decide da lì. `ln_invoice_create` diventa
  `node-state`; `/plan` esclude tutto ciò che non è `read`.
- `bitcoin_rpc` con allowlist di metodi in sola lettura; i metodi di wallet e invio passano solo
  dagli strumenti dedicati.
- Seed fuori dal modello: importazione e visualizzazione della mnemonica solo da un comando umano
  da terminale (`bitcode wallet import`), mai come argomento di uno strumento.
- Ambiente pulito per i processi figli della shell: allowlist di variabili, nessuna chiave API o
  credenziale ereditata.
- Proiezione sicura dei dati prima di sessioni, hook ed eventi: rimozione di segreti, payload
  firmati e credenziali dai risultati degli strumenti prima che vengano salvati o rimandati al
  modello.
- Località verificata: `local: true` vale solo se l'endpoint risolve a loopback; le restrizioni
  "solo locale" sopravvivono a fallback, cambio modello, resume e compattazione.

Criteri di uscita: test che provano ognuna delle righe "Blocking" della sezione 4 come chiusa;
nessun nome di strumento finanziario scritto a mano nel loop.

## Fase 2: motore finanziario unico per tutti i rail

Branch: `feat/unified-finance-engine`, poi un branch per rail. Dimensione: L. Dipende dalla fase 1.

Lavori:
- Estrarre da `src/finance/` un motore comune: intento validato, proposta, controllo di policy
  prima e dopo la preparazione, approvazione legata all'identità canonica della proposta, uso
  singolo, audit durevole, riconciliazione. Lo schema è quello della sezione 5 di
  `ARCHITECTURE.md`.
- Adattatori per rail, in quest'ordine: Bitcoin on-chain (già esistente, da migrare), Lightning
  (importo massimo approvato distinto dalla stima delle fee), Cashu, RGB via kaleido-mcp (importi
  convertiti in unità base dal nostro codice, perché kaleido-mcp non lo fa).
- I vecchi strumenti `wallet_send`, `ln_invoice_pay`, `cashu_send`, `cashu_melt` e l'invio RGB
  diventano solo "prepara proposta". L'esecuzione passa sempre da `bitcode finance execute` o
  dalla card di approvazione del Desktop, che mostra gli stessi campi.
- Ledger di proposte, approvazioni e budget con scrittura atomica e lock tra processi; il JSONL
  resta solo per l'audit.
- `--allow-payments` nei comandi one-shot smette di autorizzare in blocco: una run non presidiata
  può solo preparare.

Criteri di uscita: su signet e Mutinynet, una spesa per ciascun rail passa da proposta, policy,
approvazione ed esecuzione, con audit e riconciliazione; un test di concorrenza dimostra che due
processi non possono consumare la stessa approvazione né superare il budget giornaliero.

## Fase 3: loop dell'agente e provider

Branch: `feat/agent-loop-upgrade`. Dimensione: M. Può partire in parallelo alla fase 2.

Lavori:
- Compattazione automatica quando il contesto supera una soglia della finestra del modello, con la
  stessa logica di `compactContext` (`src/context.mjs:54`) e salvataggio della sessione prima.
- Prompt caching per Anthropic (`cache_control` su system prompt, definizioni degli strumenti e
  prefisso stabile della conversazione) e uso della cache automatica dove il provider la offre.
  Mostrare i token in cache nel contatore di utilizzo.
- Esecuzione concorrente delle chiamate in sola lettura dello stesso turno; quelle mutanti restano
  in sequenza.
- Input immagine nella CLI (`@immagine.png` e incolla), per i provider che lo supportano.
- Strumento `web_search` opzionale, disattivato nelle sessioni finanziarie e in modalità solo
  locale.
- Registro dei modelli con finestra di contesto e capacità (strumenti, immagini, reasoning) per
  provider, usato da `/models`, dalla compattazione e da `doctor`.

Criteri di uscita: una sessione lunga su un modello cloud si compatta da sola senza perdere coppie
tool call/risultato; il test dei provider verifica le intestazioni di cache; misurazione prima e
dopo del costo per turno su una sessione di riferimento.

## Fase 4: refactoring del nucleo condiviso

Branch: `refactor/shared-core`. Dimensione: M. Dopo le fasi 1 e 3, per non rifare due volte gli
stessi file.

Lavori:
- Spezzare `src/cli.mjs` in comandi (`src/commands/<nome>.mjs`) e un dispatcher; spezzare
  `desktop/core/controller.mjs` per area (run, approvazioni, progetti, finanza).
- Un solo registro di strumenti file usato da CLI e worker del Desktop, con il confine dei percorsi
  passato come parametro. Il Desktop oggi riadatta `read_file`, `edit_file`, `grep` e `glob`.
- Unificare la lettura dei percorsi di `@path` con gli helper dei file, come chiede la sezione 4.

Criteri di uscita: nessun file sorgente sopra le 600 righe; nessuna differenza di comportamento
nei test esistenti; la stessa suite di test degli strumenti gira contro CLI e worker.

## Fase 5: Desktop e distribuzione

Branch: `feat/desktop-distribution`. Dimensione: M. Dopo la fase 4.

Lavori:
- Pacchetti AppImage e `.rpm` oltre al `.deb`, per amd64 e arm64 (la CI nativa arm64 c'è già).
- Aggiornamenti: controllo della release GitHub firmata, verifica di checksum e firma prima
  dell'installazione, nessun aggiornamento silenzioso.
- Socket di attach dalla CLI a una sessione del Desktop, già previsto nel piano del Desktop.
- Checkpoint e undo nel Desktop allineati a quelli della CLI, con lo stato finanziario escluso dagli
  snapshot.
- Valutare macOS come obiettivo successivo alla 1.0: il sandbox Bubblewrap non esiste lì, quindi
  serve prima un progetto del confine.

Criteri di uscita: installazione e aggiornamento verificati su Ubuntu e Fedora, x64 e arm64,
registrati in `docs/releases/1.0.md`.

## Fase 6: modelli locali affidabili

Branch: `feat/local-model-evals`. Dimensione: M. In parallelo alle fasi 4 e 5.

Lavori:
- Suite di valutazione ripetibile per QVAC, Ollama e LM Studio: chiamate di strumenti corrette,
  loop, rispetto degli argomenti, compiti di coding brevi e preparazione di proposte finanziarie.
- Risultati per modello salvati in `docs/` e usati da `doctor` e `/models` per consigliare un
  modello adatto all'hardware.
- Rilevare i loop dei modelli piccoli (stessa chiamata ripetuta) e fermare la run con un messaggio
  chiaro, invece di consumare il budget di strumenti.

Criteri di uscita: la suite gira in locale con un comando e produce un report confrontabile tra
versioni.

## Fase 7: documentazione e release 1.0

Branch: `release/1.0`. Dimensione: S.

Lavori:
- Riscrivere `ARCHITECTURE.md` sullo stato reale dopo le fasi 1 e 2 (la sezione "non
  implementato" diventa descrizione del sistema).
- `docs/reference.md`, README in inglese e italiano, `CHANGELOG.md`, sito.
- Revisione di sicurezza del confine finanziario da parte di una persona esterna al progetto
  prima di togliere l'avviso "solo fondi di test" per qualsiasi rail.
- Release con lo stesso flusso verificato della 0.3.0 (asset costruiti in CI, checksum, pubblicazione
  da GitHub Actions).

Criteri di uscita: tutte le righe della sezione 4 di `ARCHITECTURE.md` chiuse o documentate come
limite noto; record di verifica completo; tag `v1.0.0`.

## Ordine e parallelismo

```text
F0 ──> F1 ──> F2 ───────────────┐
        └──> F3 ──> F4 ──> F5 ──┼──> F7
                    F6 ─────────┘
```

F1 e F2 sono il percorso critico: sono quelle che separano bitcode da un normale agente di coding con
un wallet attaccato. F3 e F6 portano il miglioramento più visibile nell'uso quotidiano e possono
andare avanti in parallelo.

## Fuori da questo piano

- Mainnet per le spese gestite dall'agente: resta disattivata finché la revisione esterna della
  fase 7 non è chiusa.
- WDK come backend wallet: si valuta dopo la 1.0, quando l'interfaccia degli adattatori della fase 2
  è stabile.
- Firma isolata a livello di sistema operativo (processo firmatario separato): va progettata dopo la
  fase 2, perché dipende dalla forma finale delle proposte.
