# Registri della wiki

`index.md`, `log.md`, `sources.md` e `overview.md` stanno nella radice di `wiki/` e sono esenti dalla validazione del frontmatter.

## `sources.md`

```markdown
# Sorgenti processate

| File       | SHA256 (12 car.) | Ultimo ingest | Pagine toccate             |
| ---------- | ---------------- | ------------- | -------------------------- |
| raw/foo.md | a3f1b2c4d5e6     | 2026-06-28    | [[pagina-a]], [[pagina-b]] |
```

- "File" è il path completo relativo a `raw/`, sottocartelle incluse. È solo l'**ultima posizione nota**; l'identità per il dedup è il **checksum**.
- File spostato o rinominato con lo stesso checksum: aggiorna il path, non aggiungere una riga.
- Due file con lo stesso checksum che coesistono (duplicato): una riga ciascuno.
- "Pagine toccate" elenca tutte le pagine che dipendono dalla sorgente, anche aggiunte in ingest successivi.
- Re-ingest dello stesso file: aggiorna la riga esistente.
- Registra anche gli ingest senza pagine ("nessuna pagina"), altrimenti al lint risultano sorgenti mai processate.

## `index.md`

Catalogo per categoria, una riga per pagina con breve descrizione e conteggio fonti. Aggiornalo a ogni ingest.

## `log.md`

Append-only, con `wikiAppendLog`. Intestazione obbligatoria (per parsabilità):

```
## [YYYY-MM-DD] <ingest|query|lint|refactor> | <titolo breve>
```

Voce di ingest:

```
## [YYYY-MM-DD] ingest | nome-file-sorgente
- Checksum: <sha256-12-chars>
- Pagine create: [[pagina-1]], [[pagina-2]]
- Pagine aggiornate: [[pagina-3]]
- Note: ...
```

## `overview.md`

Sintesi corrente in 1-2 pagine: concetti chiave, workflow principali, punti aperti, con link alle pagine pertinenti. Aggiornala quando un ingest cambia in modo significativo il quadro.
