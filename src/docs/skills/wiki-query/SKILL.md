---
name: wiki-query
description: Risponde a domande sul dominio <dominio> usando la wiki, con citazioni a pagine e sorgenti, e propone se archiviare la risposta. Usa quando l'utente fa una domanda di dominio o chiede "ho già scritto qualcosa su X?". Funziona in sola lettura.
---

# Query sulla wiki di <dominio>

I passi citano i tool del server `wiki-mcp-api` e, dove serve, l'equivalente da file e shell. Se i tool `wiki*` non ci sono (cercali anche con `ToolSearch`), usa le equivalenze di `wiki-ingest/references/senza-mcp.md`. Funziona in sola lettura anche senza server.

1. **Orientati.** Leggi la pagina `index` (`wikiReadPage`, oppure `wiki/index.md`) per un quadro d'insieme, poi cerca candidati con `wikiSearch` (`q`, `tag`, `tipo`, `stato`) o `wikiListPages` (`categoria` = cartella); senza server `grep -ril '<termine>' wiki` e `grep -r '^tags:.*<tag>' wiki`. L'indice è manuale e può essere disallineato: non fidarti solo di quello.
2. **Leggi le pagine rilevanti** (di solito 3-8) con `wikiReadPage`, oppure i file in `wiki/`. Scarta i candidati poco pertinenti già dallo `snippet` di `wikiSearch`.
3. **Sintetizza** con citazioni esplicite alle pagine wiki e, dove rilevante, alle sorgenti di `raw/` (leggibili con `wikiReadRaw` se i tool sulle sorgenti sono disponibili).
4. **Non inventare.** Se la wiki non copre l'argomento, dillo e indica la pagina più vicina; non colmare il buco con la memoria generale come se fosse documentazione del progetto.
5. **Segnala i buchi.** Se la risposta rivela un argomento non documentato, o una pagina smentita da un'altra, dillo.

<aggiungi le regole di risposta proprie del dominio, per esempio come distinguere norma e software>

## Archiviare la risposta

**Proponi** una delle tre strade: nuova pagina in `analisi/`, sezione aggiuntiva di una pagina esistente, oppure niente. Non scrivere senza il consenso dell'utente. Se accetta serve poter scrivere (`wikiWritePage` e `wikiAppendLog`, oppure i file di `wiki/` direttamente); se i tool di scrittura mancano o rifiutano per permesso (server remoto in sola lettura) descrivi cosa andrebbe scritto, o proponilo con `wikiProposePage` se c'è. Formato: skill `wiki-ingest`, `references/convenzioni-pagine.md`. Poi appendi a `log.md`:

```
## [YYYY-MM-DD] query | breve titolo della domanda
- Pagine consultate: [[...]]
- Filata in: [[...]]
```
