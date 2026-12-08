# Spec: scrittura remota della wiki via HTTP

Stato: bozza da discutere. Nessun codice scritto.

## Problema

Oggi il server HTTP è in sola lettura. L'unica «scrittura» remota è `wikiProposePage`, che apre
una pull request e aspetta un umano. Un'interfaccia utente costruita su un agente Mastra che usa
`wiki-mcp-api` via HTTP non può quindi fare ingest né correggere una pagina: può solo proporre.

Il limite non è nei permessi (principal, gruppi, `access`, `canWrite` esistono già) ma in dove sta
la verità della wiki: il repo git. Il server serve un checkout che `deploy/sync-wiki.sh` allinea al
remoto con `fetch` + `reset --hard` ogni ~90 s (pochi secondi col webhook). Qualunque scrittura
fatta sul checkout verrebbe cancellata al giro successivo. In più, nel deploy systemd il processo del
server vede il checkout con `ReadOnlyPaths`: scrive solo l'utente `wikisync`.

## Decisione

**Il server HTTP scrive nel repo, non sul checkout.** Una scrittura remota diventa un commit diretto
sul branch seguito dal sync, tramite l'API GitHub (lo stesso client di `src/github.ts`, senza branch
né PR). Il sync resta com'è: il commit arriva al checkout per la stessa strada di ogni altra modifica.

Conseguenze:

- il repo resta l'unica fonte di verità; il checkout resta di sola lettura, il sync e i permessi di
  deploy non cambiano;
- la storia git registra autore (il principal) e motivo di ogni modifica;
- `wikiRawDiff`, Obsidian, gli editor locali e il flusso stdio continuano a funzionare;
- i conflitti si risolvono con la concorrenza ottimistica di git/GitHub, non con lock sul server.

Scartate: scrivere in locale e fare `commit`+`push` dal server (il server diventerebbe un secondo
scrittore git con rebase e conflitti da gestire, e il sync dovrebbe integrare invece di allinearsi);
abbandonare git per un database (si perdono diff, revisione, storia e il flusso locale).

## Contratto dei tool

Stessi nomi e stessi input del trasporto stdio, così skill, `instructions` e agenti funzionano senza
distinguere il trasporto. Si aggiunge un campo opzionale a entrambi i trasporti.

### `wikiWritePage` (HTTP, solo per chi ha `write` su quella wiki)

Input: `path`, `content` come oggi, più `baseChecksum?` (SHA256, 12 caratteri, lo stesso formato di
`wikiChecksum`). Perché l'agente lo abbia senza i tool delle sorgenti (che su HTTP sono spenti per
default), `wikiReadPage` aggiunge un campo `checksum` alla risposta, su entrambi i trasporti.

- `baseChecksum` presente: la pagina deve esistere sul branch con quel contenuto, altrimenti
  `conflict`.
- `baseChecksum` assente: la pagina **non** deve esistere sul branch, altrimenti `conflict` (non si
  sovrascrive alla cieca una pagina che non si è letta).
- Esito ok: `{ success: true, checksum, commit, warnings }`.
- Esito conflitto: `{ success: false, error: 'conflict', currentChecksum }`, mai il contenuto
  corrente (l'agente rilegge con `wikiReadPage`, che applica i permessi).

Su stdio `baseChecksum` è facoltativo e, se presente, viene confrontato col file locale: stessa
semantica, così un agente può usare la stessa disciplina ovunque.

### `wikiAppendLog` (HTTP, solo per chi ha `write`)

Nessun `baseChecksum`: un'aggiunta in coda non dipende dal contenuto precedente. Sul conflitto il
server rilegge e ritenta da solo (massimo 3 volte, poi `conflict`).

### Pagine radice

`index.md`, `sources.md`, `overview.md` sono scrivibili con `write` (servono all'ingest), con
`baseChecksum` obbligatorio come le altre. `log.md` solo via `wikiAppendLog`.

### Fuori da questa spec

- Scrittura di più file in un commit unico (ingest da remoto pulito). Fase 2: API git data
  (blob → tree → commit → aggiornamento non forzato del ref, riprova se non fast-forward).
- `raw/`: mai scrivibile da remoto, su nessun trasporto.

## Concorrenza

1. Il server legge il file dal branch (`getFile`): contenuto e SHA del blob.
2. Confronta `baseChecksum` con lo SHA256 del contenuto letto. Diverso → `conflict`.
3. `putFile` con lo SHA del blob: se nel frattempo qualcuno ha committato, GitHub rifiuta
   (409/422) → `conflict`. Per una pagina nuova `putFile` senza SHA fallisce se il file esiste.

Il confronto è sempre col **branch**, non col checkout: il checkout può essere indietro di un sync.

Caso da coprire: qualcuno ha pushato da locale e il checkout non l'ha ancora preso. L'agente legge la
versione vecchia, scrive con quel checksum, riceve `conflict`, rilegge… e vede ancora la versione
vecchia fino al sync. Per non lasciarlo in un giro a vuoto, sul conflitto il server mette nella
sovrapposizione (sezione successiva) la versione del branch che ha appena letto con `getFile`: la
rilettura restituisce subito la versione giusta con il suo `checksum`.

## Rileggere ciò che si è appena scritto

Dopo il commit il checkout è indietro fino al sync successivo (~90 s col timer). Senza rimedio
l'agente scrive, rilegge e vede la versione vecchia; il suo `baseChecksum` successivo sarebbe
comunque giusto (viene dalla risposta della scrittura), ma ricerca, grafo e lettura no.

Rimedio: **sovrapposizione in memoria**, per wiki. Dopo un commit riuscito (o un conflitto, vedi
sopra) il server tiene `{ path → contenuto, checksum, commit? }`. `getPage`, ricerca, grafo e stato leggono la sovrapposizione al posto
del file del checkout. Una voce si scarta quando il checkout la raggiunge: HEAD del checkout contiene
quel commit (`git merge-base --is-ancestor`, in sola lettura) o il file su disco ha lo stesso
checksum. Rete di sicurezza: scadenza dopo 10 minuti, con un avviso nel log (vuol dire che il sync
non sta funzionando).

La sovrapposizione è condivisa tra i principal ma non salta i permessi: i filtri di visibilità si
applicano alla pagina sovrapposta come a quella su disco (si inserisce sotto `loadAllPages`, prima
di `visiblePages`).

Facoltativo: dopo il commit il server chiede subito un sync al receiver del webhook
(`127.0.0.1`), per accorciare la finestra. Non è necessario: il timer basta, la sovrapposizione
copre la finestra.

## Permessi

- Nuovo livello `write` accanto a `read` e `propose`, con la stessa forma:
  - `access.write` in `WIKI_CONFIG` (gruppi JWT; `write` implica `read`);
  - campo `write` nel file dei token (`"*"` o elenco di wiki, sottoinsieme di `wikis`);
  - `MCP_JWT_WRITE` per le wiki senza `access`.
- Il token legacy non scrive mai (come non propone).
- Sulla pagina esistente: `canWrite` (oggi = `canRead`). Una pagina esistente ma non visibile
  risponde come una pagina inesistente («nascosta = inesistente»), quindi una scrittura senza
  `baseChecksum` su una pagina nascosta deve fallire con lo stesso messaggio di un path non valido,
  non con `conflict` (che ne rivelerebbe l'esistenza).
- Frontmatter in ingresso: stessa `validateFrontmatter` di stdio; chi non è admin non cambia
  l'effetto di `visibilita`/`gruppi` di una pagina esistente (`accessSignature`) e crea una pagina
  riservata solo con un proprio gruppo, come per le proposte.

## Configurazione

Proposta: un blocco `github` per wiki, condiviso da proposte e scritture (`repo`, `branch`,
`pathPrefix`, `tokenEnv`, `botName`/`botEmail`, `apiUrl`), più `writes: { enabled, maxContentChars,
rateLimitMax, rateLimitWindowSeconds }`. Il blocco `proposals` attuale resta valido e si continua a
leggere (compatibilità).

Il token GitHub deve avere `contents: write` sul repo della wiki. Se il branch è protetto (review
obbligatoria), il commit diretto fallisce: va concessa l'eccezione al bot oppure si usa la fase con
auto-merge (vedi «Decisioni aperte»).

## Audit, metriche, istruzioni

- `audit` come ogni tool, più `annotateAudit({ commit, action: 'create'|'update' })`; argomenti
  registrati: path, lunghezze, presenza di `baseChecksum`, mai il contenuto. Nuovo esito `conflict`
  nel vocabolario chiuso.
- Metrica `wiki_mcp_writes_total{wiki,outcome}`.
- Il commit porta `Written-by: <user> (<id>)` come ultima riga, con la stessa sanitizzazione di
  `src/proposal-text.ts`.
- La stringa `instructions` della variante HTTP dice che le scritture sono disponibili solo se il
  principal ha `write`, e spiega `baseChecksum` e `conflict`.
- Rate limit per principal, come per le proposte.

## Cosa cambia nelle regole del repo

`CLAUDE.md` e il commento in `src/server.ts` dicono «mai un tool di scrittura immediata in
`buildRemoteServer`». Questa spec lo rivede: in `buildRemoteServer` può esistere solo la scrittura
**tramite commit sul repo**, mai su file del checkout. La regola diventa «il server HTTP non scrive
mai sul filesystem servito».

## Test

- Client GitHub finto (`tests/fake-github.ts`) esteso con SHA dei blob e rifiuto sui conflitti.
- Conflitto su `baseChecksum` errato, su pagina nuova già esistente, su commit concorrente fra lettura
  e scrittura.
- «Nascosta = inesistente»: pagina riservata, principal senza gruppo, risposta identica a path non
  valido; audit `denied`.
- Sovrapposizione: lettura subito dopo la scrittura; scarto quando il checkout raggiunge il commit;
  nessuna fuga di pagine nascoste da ricerca/grafo/stato tramite la sovrapposizione.
- Legacy e principal senza `write`: tool non montato o rifiutato (vedi decisioni).

## Decisioni aperte

1. **Montaggio del tool.** Montarlo su HTTP per tutti e rifiutare chi non ha `write`, oppure
   nasconderlo? Il server è costruito una volta per wiki, non per principal: nasconderlo per
   principal richiede di filtrare `tools/list`. Proposta: montato se la wiki ha `writes.enabled`,
   rifiuto per chi non ha `write`.
2. **Branch protetto.** Commit diretto con eccezione per il bot, oppure ramo + PR con auto-merge
   (più lento, ma passa dai controlli del repo)?
3. **Configurazione.** Blocco `github` condiviso con le proposte o `writes` autonomo che ripete
   `repo`/`tokenEnv`?
4. **Sync immediato.** Chiamare il receiver del webhook dopo ogni commit, o affidarsi a timer +
   sovrapposizione?
5. **Fase 2.** Scrittura di più file in un commit unico prima o dopo il primo rilascio?
