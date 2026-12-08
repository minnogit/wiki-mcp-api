# Lavorare senza il server MCP

Il server `wiki-mcp-api` legge e scrive gli stessi file del repo: i due modi sono intercambiabili, anche nella stessa sessione. Senza server si lavora direttamente su file, shell e git. I comandi vanno lanciati dalla radice del repo.

Prima di concludere che il server manca, cerca i tool `wiki*` anche con `ToolSearch` (query `wiki`): possono essere differiti.

> **Da adattare.** Nei comandi `raw/` è il nome della cartella delle sorgenti. Se in `sources.md` i path hanno il prefisso `raw/` (come nell'esempio di `registri.md`) tienilo; se sono relativi a `raw/` toglilo (vedi la nota sul prefisso nella tabella). Allinea anche i valori di `tipo` e `stato` alle tue convenzioni.

## Equivalenze

| Con il server                 | Senza il server                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wikiListRaw`                 | `find raw -type f -name '*.md' -print0 \| sort -z \| xargs -0 sha256sum \| awk '{printf "%s %s\n", substr($1,1,12), $2}'`: checksum (12 car.) e path **con** prefisso `raw/` (`wikiListRaw` lo restituisce senza: per avere path relativi a `raw/` usa `(cd raw && find . ... \| awk '{... substr($2,3)}')`) |
| `wikiChecksum <file>`         | `sha256sum raw/<file> \| cut -c1-12` (per un file di `wiki/`: `wiki/<file>`)                                                                                                                                                                                                                                 |
| `wikiRawDiff`                 | `git log --oneline -- raw/<file>`; trova il commit con il checksum registrato (`git show <commit>:raw/<file> \| sha256sum \| cut -c1-12`); poi `git diff <commit> -- raw/<file>`                                                                                                                             |
| `wikiReadRaw`, `wikiReadPage` | leggi il file: `raw/<file>`, `wiki/<slug>.md`                                                                                                                                                                                                                                                                |
| `wikiListPages`               | `grep -r --include='*.md' '^tipo:' wiki` e leggi il frontmatter; per cartella: `ls wiki/<categoria>`                                                                                                                                                                                                         |
| `wikiSearch`                  | `grep -ril '<termine>' wiki`; per i tag `grep -r '^tags:.*<tag>' wiki`; poi leggi le pagine candidate                                                                                                                                                                                                        |
| `wikiWritePage`               | scrivi il file in `wiki/` (garanzie sotto)                                                                                                                                                                                                                                                                   |
| `wikiWritePages`              | scrivi i file in `wiki/` uno alla volta, poi accoda la voce a `wiki/log.md` (garanzie sotto); prima di scrivere ricontrolla che nessuno li abbia cambiati                                                                                                                                                    |
| `wikiAppendLog`               | accoda a `wiki/log.md` (garanzie sotto)                                                                                                                                                                                                                                                                      |
| `wikiGraph`                   | sezione «Link, orfani e link rotti»                                                                                                                                                                                                                                                                          |
| `wikiStatus`                  | `find wiki -name '*.md' \| wc -l`; per tipo: `grep -rh '^tipo:' wiki \| sort \| uniq -c`                                                                                                                                                                                                                     |

Cosa si perde senza server: la ricerca per rilevanza (stemming, pesi su titolo e tag), il lock sulle scritture e la validazione automatica. Con `grep` servono più letture per scartare i candidati.

## Garanzie che con il server sono automatiche e senza diventano tue

1. **Mai scrivere in `raw/`.** Con il server lo impedisce il codice; senza è solo una regola.
2. **Frontmatter valido** dopo ogni scrittura: `tipo` tra i valori della tua tassonomia, `tags` lista non vuota, `fonti` lista, `aggiornato` in formato `YYYY-MM-DD`, `stato` in `bozza | stabile | da-rivedere`. Rileggi il file appena scritto. `index.md`, `log.md`, `sources.md` e `overview.md` sono esenti.
3. **Permessi** (se la wiki li usa): `visibilita`/`gruppi` valgono solo se scritti correttamente; un valore sbagliato di `visibilita` rende la pagina riservata.
4. **Percorsi**: scrivi solo dentro `wiki/`, file `.md`, senza `..`.
5. **`log.md` solo in append**, con l'intestazione `## [YYYY-MM-DD] <ingest|query|lint|refactor> | <titolo breve>`. Esempio: `printf '\n## [2026-12-08] query | titolo\n- Pagine consultate: [[x]]\n' >> wiki/log.md`. Non riscrivere le voci vecchie.
6. **Un solo scrittore alla volta.** Se un'altra sessione o il server possono scrivere sulla wiki, controlla `git status` prima di scrivere.
7. **Checksum** = primi 12 caratteri dello SHA256.

## Link, orfani e link rotti

Sostituisce `wikiGraph` nel lint. Confronta le pagine per nome di file, ignorando la cartella (due pagine con lo stesso nome in cartelle diverse si confondono).

```bash
T=$(mktemp -d); cd wiki
slug() { sed 's/^\[\[//; s#.*/##; s/\.md$//; s/\\$//' | grep -E '^[A-Za-z0-9_.-]+$' | sort -u; }
find . -name '*.md' | sed 's#.*/##; s#\.md$##' | sort -u > "$T/tutte"
find . -name '*.md' ! -name index.md ! -name log.md ! -name sources.md ! -name overview.md \
  | sed 's#.*/##; s#\.md$##' | sort -u > "$T/pagine"
grep -rhoE '\[\[[^]|#]+' --include='*.md' . | slug > "$T/link-tutti"
grep -rhoE '\[\[[^]|#]+' --include='*.md' \
  --exclude=index.md --exclude=log.md --exclude=sources.md --exclude=overview.md . | slug > "$T/link-pagine"
echo "link rotti (puntano a una pagina che non esiste):"; comm -13 "$T/tutte" "$T/link-tutti"
echo "orfani (nessun link in ingresso da altre pagine):"; comm -23 "$T/pagine" "$T/link-pagine"
```

I link da `index.md`, `log.md`, `sources.md` e `overview.md` non contano come link in ingresso (come per `wikiGraph`), ma un link rotto lì dentro è comunque un problema. Controlla a mano i risultati: un `[[...]]` in un esempio o in un segnaposto (`[[pagina]]`) compare come link rotto. Per i collegamenti mancanti (coppie che dovrebbero linkarsi) serve la lettura delle pagine.
