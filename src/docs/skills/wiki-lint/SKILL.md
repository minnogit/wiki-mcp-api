---
name: wiki-lint
description: Controlla la salute della wiki di <dominio> (contraddizioni, pagine stale rispetto a raw/, orfani, link rotti, tag duplicati, lacune) e scrive un report senza correggere nulla. Usa quando l'utente dice "lint" o "controlla la wiki".
---

# Lint della wiki di <dominio>

Senza il server MCP (tool `wiki*` assenti, cercali anche con `ToolSearch`) usa le equivalenze di `wiki-ingest/references/senza-mcp.md`: la sezione «Link, orfani e link rotti» sostituisce `wikiGraph`, `find` + `sha256sum` sostituiscono `wikiListRaw`. Il lint senza server è più laborioso: coppie da collegare, contraddizioni e lacune richiedono la lettura delle pagine.

Strumenti: `wikiListPages` (frontmatter di tutte le pagine), `wikiGraph` (mappa dei link), `wikiStatus` (conteggi per `tipo`/`stato`, ultimo aggiornamento), `wikiListRaw` (path e checksum delle sorgenti, una chiamata ricorsiva).

Controlla:

1. **Contraddizioni** tra pagine.
2. **Pagine stale**, con due segnali distinti:
   - `stato: da-rivedere` (segnale esplicito);
   - confronto dei checksum attuali di `raw/` (`wikiListRaw`) con quelli di `sources.md`, per **checksum** e non per path: un file spostato o rinominato non è "sparito più nuovo", va solo aggiornato il path. Un checksum cambiato indica una sorgente modificata dopo l'ultimo ingest: le pagine che la citano in `fonti` sono probabilmente stale se il loro `aggiornato` la precede.
3. **Orfani**: campo `orphans` di `wikiGraph` (esclude già `index`, `log`, `sources`, `overview`).
4. **Concetti senza pagina**: termini ricorrenti in più pagine ma senza pagina propria.
5. **Collegamenti mancanti**: coppie A/B che dovrebbero linkarsi (campo `reverse`).
6. **Frontmatter inconsistente**: tag, tipi, date. Controlla la distribuzione dei tag: una lunga coda di tag usati una volta è normale, ma cerca le **coppie quasi-duplicate** (singolare/plurale, sinonimi) che spezzano un cluster reale.
7. **Link rotti**: slug presenti come chiave in `reverse` ma assenti da `wikiListPages`.
8. **Lacune di copertura**: aree del dominio sotto-documentate.
9. **Fonti mai ingerite**: file di `raw/` assenti da `sources.md`.

<aggiungi i controlli propri del dominio>

## Esito

Report sintetico in `analisi/lint-YYYY-MM-DD.md` (`tipo: analisi`) con `wikiWritePage` (o il file in `wiki/`), e voce in `log.md` con `wikiAppendLog` (o accodando al file):

```
## [YYYY-MM-DD] lint | <titolo breve>
```

**Non correggere nulla automaticamente.** Proponi all'utente cosa sistemare e aspetta la sua scelta. Se non puoi scrivere (server in sola lettura) restituisci il report nella risposta.
