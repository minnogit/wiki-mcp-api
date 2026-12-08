# Spec: scrittura remota della wiki via HTTP

Stato: implementata sul branch `feat/scrittura-remota`. Dettagli d'uso nel README, sezione
«Scrittura remota»; contratto per chi tocca il codice in `CLAUDE.md` («Remote writes»).

## Problema

Il server HTTP era in sola lettura. L'unica «scrittura» remota era `wikiProposePage`, che apre una
pull request e aspetta un umano. Un'interfaccia utente costruita su un agente (per esempio Mastra)
che usa `wiki-mcp-api` via HTTP non poteva fare ingest né correggere una pagina.

Il limite non era nei permessi ma in dove sta la verità della wiki: il repo git. Il server serve un
checkout che `deploy/sync-wiki.sh` allinea al remoto con `fetch` + `reset --hard` (timer ~90 s,
webhook in pochi secondi); nel deploy systemd il processo del server lo vede con `ReadOnlyPaths`.
Una scrittura sul checkout verrebbe cancellata al sync successivo, e oggi non è nemmeno possibile.

## Decisione

**Il server HTTP scrive nel repo, non sul checkout.** Una scrittura remota è un commit sul branch
seguito dal sync, fatto con l'API git di GitHub (`src/writes.ts`). Il sync non cambia.

- Il repo resta l'unica fonte di verità; checkout, sync e permessi di deploy non cambiano.
- La storia git registra autore (trailer `Written-by`) e motivo di ogni modifica.
- `wikiRawDiff`, Obsidian, gli editor locali e il flusso stdio continuano a funzionare.
- I conflitti si risolvono con la concorrenza ottimistica, non con lock sul server.

Scartate: scrivere in locale e fare `commit`+`push` dal server (secondo scrittore git, rebase,
credenziali sul server, sync da «allinea» a «integra»); abbandonare git per un database (si perdono
diff, revisione, storia e il flusso locale).

## Scelte prese

| Tema | Scelta |
| --- | --- |
| Visibilità dei tool | montati per tutti i client delle wiki con `writes`; chi non ha `write` riceve un rifiuto (`write-not-allowed`). Il server è uno per wiki, non per principal |
| Configurazione | un blocco `github` per wiki (repo, branch, `pathPrefix`, `tokenEnv`, bot, `apiUrl`) condiviso da `writes` e `proposals`, che portano solo i propri limiti. Il vecchio formato di `proposals` (con `repo` dentro) non è più accettato |
| Sync dopo il commit | nessuna chiamata dal server: GitHub invia il `push` webhook anche per i commit via API, e il receiver esistente sincronizza. La finestra fino al sync la copre la sovrapposizione in memoria. Chiamare il receiver dal server avrebbe richiesto di dargli `WEBHOOK_SECRET` e di falsificare un payload firmato |
| Più file | `wikiWritePages`: più pagine e una voce di log in un commit unico; anche la scrittura di una pagina passa dalla stessa strada (API git: tree, commit, aggiornamento del ref senza forzare) |
| Branch protetto | oggi non lo è. Se lo diventa, GitHub rifiuta l'aggiornamento del ref e il tool risponde «branch protetto» (`GitHubError` di tipo `protected`). Strade: eccezione per il bot nella protezione o nel ruleset, oppure niente `writes` e solo proposte. Un'eventuale modalità «PR con auto-merge» resta possibile senza cambiare il contratto dei tool |
| Compatibilità | non mantenuta dove complicava: formato di `proposals`, risposta di `wikiWritePage` (ora `{success, commit, files}`), nome del server remoto (`remote` invece di `read-only` quando scrive) |

## Contratto dei tool

Stessi nomi e input su stdio e HTTP: `wikiWritePage`, `wikiWritePages`, `wikiAppendLog`. Dietro c'è
un `PageWriter`: locale (filesystem, stdio) o remoto (commit, HTTP).

- `wikiReadPage` restituisce `checksum` (SHA256 dei byte del file, 12 caratteri, come
  `wikiChecksum`). Non compare nei risultati di ricerca ed elenco.
- **Remoto**: una pagina esistente richiede `baseChecksum` uguale alla versione **del branch**; una
  pagina nuova lo omette e non deve esistere. Altrimenti
  `{ success: false, error: 'conflict', conflicts: [{ path, currentChecksum | null }] }` e nessun
  file scritto. **Locale**: `baseChecksum` facoltativo, confrontato col file se presente.
- Esito ok: `{ success: true, commit | null, files: [{ path, checksum, action }], log? }`, con
  `action` `create`, `update` o `unchanged` (contenuto identico: nessun commit).
- `wikiWritePages`: tutto o niente. `index.md`, `sources.md`, `overview.md` scrivibili; `log.md` solo
  in coda (`logEntry`, `wikiAppendLog`, senza checksum).
- `raw/` mai scrivibile, su nessun trasporto.

## Concorrenza

1. Si legge la testa del branch e tutti i file a quel commit (istantanea coerente).
2. Permessi, regole di visibilità, poi confronto dei `baseChecksum`.
3. Tree con `base_tree` + commit con genitore la testa letta + aggiornamento del ref senza forzare.
4. Se il ref è avanzato (422 «not a fast forward», tipo `conflict`): si ricomincia dal punto 1, fino
   a 4 tentativi. I controlli per file decidono: se i file in gioco non sono cambiati il commit passa.

## Rileggere ciò che si è appena scritto

Sovrapposizione in memoria nel service (`rememberRemote`): le pagine appena committate (e, su un
conflitto, la versione del branch) sono servite da `loadAllPages`/`getPage` **prima** del filtro di
visibilità. Una voce si scarta quando il file nel checkout cambia rispetto a quando è nata (il sync
ha portato quel commit o uno successivo), oppure dopo 10 minuti con un avviso `overlay-expired`.
Niente git nel checkout (appartiene a un altro utente nel deploy). Per processo.

## Permessi

- Livello `write` accanto a `read` e `propose`: `access.write` (JWT per gruppo, vale solo con
  `read`), campo `write` del file dei token (dentro `wikis`), `MCP_JWT_WRITE` per le wiki senza
  `access`, `--write` nel CLI. Il token legacy non scrive mai.
- Sulla versione del branch: `authorize(…, 'write')`. Una pagina non leggibile risponde come un
  percorso vietato, con qualunque `baseChecksum` (mai `conflict`).
- Frontmatter in ingresso: stessa `validateFrontmatter`; chi non è admin non cambia l'effetto di
  `visibilita`/`gruppi` e crea pagine riservate solo con un proprio gruppo.

## Audit e metriche

Audit per ogni chiamata (percorsi, lunghezze, `baseChecksum`, mai il contenuto), con
`writeOutcome` (`committed`, `unchanged`, `conflict`) e SHA del commit; motivo `write-not-allowed`
nel vocabolario chiuso. Metrica `wiki_mcp_writes_total{wiki,outcome}`. Rate limit per principal.

## Test

`tests/writes.test.ts`, `tests/writes-http.test.ts`, `tests/writes-config.test.ts` e i test del
permesso in `tests/jwt.test.ts`, con `tests/fake-github.ts` esteso (commit, tree, PATCH del ref non
fast-forward, gancio per commit concorrenti). Nessuna chiamata alla vera API di GitHub.

## Limiti noti

- La sovrapposizione è per processo: con più repliche, una replica diversa da quella che ha scritto
  vede la versione nuova solo dopo il sync.
- Il messaggio di GitHub per branch protetto e ruleset è riconosciuto dal testo («Protected branch»,
  «rule violation»): se GitHub lo cambia, il caso ricade su `validation` (messaggio generico).
- Le pagine eliminate non sono gestite: non esiste un tool di cancellazione.
