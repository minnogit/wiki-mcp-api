# Skill modello per una wiki

Set di tre skill **generiche** (`wiki-ingest`, `wiki-query`, `wiki-lint`) per una wiki servita da `wiki-mcp-api`. Come `CLAUDE.md` in questa cartella, sono un punto di partenza: si copiano accanto alla wiki e si adattano al dominio.

## Come usarle

1. Copia la cartella `skills/` nel progetto della tua wiki (accanto a `raw/` e `wiki/`).
2. Rinomina le tre cartelle con un prefisso del dominio (es. `second-brain-ingest`) e **cambia `name:` nel frontmatter di ogni `SKILL.md` in modo che sia uguale al nome della cartella**: una skill con `name` diverso viene saltata dal server.
3. Sostituisci i segnaposto `<...>` (dominio, tassonomia, esempi, fonti) e riscrivi la `description` con i trigger reali del tuo dominio: è ciò che il client legge per decidere se caricare la skill.
4. Indica la cartella al server con `WIKI_SKILLS_PATH` (wiki singola) o `skillsPath` (voce di `WIKI_CONFIG`). Vedi «Skill» nel README.
5. Accorcia il `CLAUDE.md` della wiki in modo che rimandi alle skill (tabella trigger → skill), così i workflow hanno una sola fonte.
6. Aggiungi al `CLAUDE.md` la sezione «Strumenti: con o senza il server MCP» (nel template `src/docs/CLAUDE.md`) e adatta `wiki-ingest/references/senza-mcp.md`: le istruzioni devono valere anche quando la wiki è aperta senza il server.

## Cosa è generico e cosa no

Generico (resta valido per qualunque dominio): i passi di INGEST con dedup per checksum, il delta con `wikiRawDiff`, QUERY, LINT, i formati di `sources.md`/`log.md`, i tool MCP da usare.

Da adattare: tassonomia delle cartelle, valori di `tipo`, regole sui tag, forma e citazione delle fonti, eventuale doppia natura del dominio (norma/software), lingua.

## Avvertenze

- Le skill **non seguono i permessi per pagina** (`visibilita`/`gruppi`): le vede chiunque raggiunga l'endpoint della wiki. Non metterci contenuto riservato.
- Citano i nomi dei tool del server (`wikiSearch`, `wikiWritePage`...). Se la superficie dei tool cambia, vanno riviste.
- I tool di scrittura esistono solo su stdio: sulle istanze HTTP di sola lettura le skill di ingest e lint descrivono cosa scriverebbero, senza poterlo fare.
