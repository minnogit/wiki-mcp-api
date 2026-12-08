# Wiki – Dominio: <nome del dominio>

> **Questo è un file template.** Copialo nella directory della tua wiki
> (accanto a `raw/` e `wiki/`, puntate da `WIKI_PATH`/`RAW_PATH`) e
> personalizza ogni sezione: il titolo, la descrizione del dominio, gli
> esempi di pagine/tag/categorie. Le parti tra `<...>` vanno sostituite; il
> resto (workflow INGEST/QUERY/LINT, forma del frontmatter, tool MCP da
> usare) è pensato per restare valido per qualunque dominio. La lingua dei
> contenuti (qui l'italiano, a titolo di esempio) è anch'essa una scelta del
> progetto: cambiala se serve, basta restare coerenti in tutta la wiki.

Questa è la configurazione che guida l'agente nella manutenzione di una wiki
personale di concetti di dominio per <descrivi qui in una riga il dominio
applicativo — es. "un CRM immobiliare", "un sistema di fatturazione SaaS",
"un gioco da tavolo e le sue regole", "una codebase e le sue convenzioni
architetturali">.

L'agente possiede e mantiene la wiki. L'utente cura le sorgenti, pone domande,
e co-evolve questo schema. L'agente **non modifica mai** `raw/`.

> Nota: opencode legge sia `CLAUDE.md` sia `AGENTS.md`. Se preferisci la
> convenzione nativa di opencode, rinomina questo file in `AGENTS.md`.

> **Workflow come skill.** I workflow INGEST/QUERY/LINT (§4-§6) possono vivere
> come skill servite via MCP: in `skills/` accanto a questo file c'è un set
> modello da copiare e adattare. In quel caso accorcia §4-§6 con un rimando
> alle skill, che diventano la fonte unica. Vedi `skills/README.md`.

## Strumenti: con o senza il server MCP

La wiki è markdown in un repo git: si può gestire **solo con file e shell**. Il server MCP
`wiki-mcp-api` (tool `wiki*`) è la via più comoda e con più controlli, ma può non esserci:
Claude avviato direttamente in questa cartella senza il server, server non partito o non
configurato.

Prima di lavorare controlla se i tool `wiki*` (`wikiSearch`, `wikiReadPage`, `wikiWritePage`...)
sono disponibili. Possono essere differiti: cercali con `ToolSearch` (query `wiki`) prima di
concludere che mancano.

- **Presenti**: usali. Validano il frontmatter, impediscono di scrivere in `raw/` e serializzano
  le scritture.
- **Assenti**: lavora sui file con le equivalenze di
  `skills/<prefisso>-ingest/references/senza-mcp.md`. I due modi leggono e scrivono gli stessi
  file, quindi sono intercambiabili.

Senza il server queste garanzie sono tue: mai scrivere in `raw/`; frontmatter valido dopo ogni
scrittura; `log.md` solo in append, con l'intestazione `## [YYYY-MM-DD] <tipo> | <titolo>`;
checksum = primi 12 caratteri dello SHA256. Le skill descrivono ogni passo in entrambi i modi.

---

## 1. Architettura

```txt
.
├── CLAUDE.md          # questo file (schema operativo)
├── raw/               # sorgenti immutabili (documentazione e analisi in markdown);
│                      # può avere sottocartelle (es. per anno/tipo) per evitare
│                      # conflitti tra sorgenti con lo stesso nome
└── wiki/              # pagine generate e mantenute dall'agente
    ├── index.md       # catalogo navigabile di tutte le pagine
    ├── log.md         # registro cronologico delle operazioni
    ├── overview.md    # sintesi corrente del dominio
    ├── sources.md     # registro sorgenti processate con checksum
    ├── concetti/      # concetti di dominio (<Entità-1>, <Entità-2>, ecc.)
    ├── soggetti/      # ruoli e attori (<Ruolo-1>, <Ruolo-2>, ecc.)
    ├── procedure/     # workflow e processi (<Processo-1>, <Processo-2>, ecc.)
    ├── normativa/     # riferimenti normativi/regolamentari, se il dominio ne ha
    ├── modello-dati/  # entità software, relazioni, stati, regole di business
    ├── analisi/       # decisioni di design, casi limite, comparazioni
    └── architettura/  # documenti trasversali a più servizi (usa tipo: analisi)
```

Le sottocartelle in `wiki/` sono indicative: aggiungile, rinominale o fondile
quando emergono nuove categorie, e rimuovi quelle che non si applicano al tuo
dominio (es. `normativa/` non serve se non c'è alcun aspetto regolamentare).
Non creare cartelle vuote "per il futuro".

Valuta se aggiungere `raw/` a `.gitignore`. Il checksum in `sources.md`
basta per dedup/staleness (§4, §6) indipendentemente dal fatto che `raw/`
sia versionato: quella scelta riguarda un'esigenza diversa, la
**diffabilità**. Se `raw/` è tracciato in git, quando una sorgente viene
re-ingerita puoi isolare esattamente cosa è cambiato (con il tool
`wikiRawDiff` se disponibile, altrimenti con `git diff`/`git show
<commit>:raw/percorso/file.md` a mano) invece di rileggere l'intero file e
confrontarlo a mano con le pagine wiki già scritte (dettaglio nel passo 3
del workflow INGEST, §4) — molto più preciso e più economico, specie su
sorgenti lunghe dove il delta reale è spesso una minima parte del file.
Se non tieni `raw/` in git, quella capacità si perde per sempre appena il
file cambia (non solo il contenuto originale: anche la possibilità di
confrontarlo con la versione precedente). Non tenerlo versionato ha senso
solo se: (a) il volume di `raw/` è grande al punto da pesare
concretamente sul repo (molti/grossi binari — valuta git-lfs o
l'esclusione mirata solo di quei file, non dell'intera cartella), o (b) le
sorgenti sono già versionate altrove (un repo esterno da cui vengono
copiate) e puoi fare `git diff`/`git log` lì invece che qui. In assenza di
questi motivi, tenerlo versionato è quasi sempre la scelta giusta.

---

## 2. Convenzioni delle pagine

**Naming**: `kebab-case` nella lingua scelta per il progetto. Esempi:
`<entita-principale>.md`, `<azione-chiave>.md`, `<ruolo-chiave>.md`. Niente
abbreviazioni se non sono di uso comune nel dominio.

**Frontmatter YAML** in cima a ogni pagina:

```yaml
---
tipo: concetto | soggetto | procedura | normativa | entita | analisi
tags: [<tag-1>, <tag-2>, ...]
fonti: [raw/nome-file-1.md, raw/nome-file-2.md]
aggiornato: YYYY-MM-DD
stato: bozza | stabile | da-rivedere
---
```

I valori di `tipo` sono un punto di partenza plausibile per domini con una
componente regolamentare/normativa; adattali al tuo — rimuovi `normativa` se
non si applica, aggiungi altri valori se il dominio ha categorie proprie che
gli enum sopra non colgono (basta restare coerenti nel tempo).

**Permessi di lettura (opzionali)**: se il server serve la wiki da remoto con
token per utente, due campi in più nel frontmatter decidono chi vede la pagina:

```yaml
visibilita: pubblica | interna | riservata
gruppi: [hr, legal] # solo con visibilita: riservata
```

- campo assente, `pubblica` o `interna`: la pagina è visibile a chiunque abbia
  accesso alla wiki (`interna` oggi vale come `pubblica`: è un'etichetta per
  distinzioni future, non dà regole in più);
- `riservata`: la vede solo chi ha almeno uno dei `gruppi` indicati; senza `gruppi`
  (o vuoto) la vede solo il gruppo speciale `admin`, che vede sempre tutto;
- `gruppi` su una pagina non riservata non ha effetto (la scrittura te lo segnala);
- un valore sconosciuto in `visibilita` (es. `riservta`) vale `riservata`: nel dubbio
  la pagina si chiude, mai si apre. Rifiutato in scrittura dal server;
- una pagina non permessa è **invisibile** a chi non la può vedere: non compare in
  ricerche, elenchi, grafo e conteggi, e `wikiReadPage` risponde come per una pagina
  inesistente. Non cercare di «scoprirla»: per te non esiste;
- un agente locale su stdio (senza token) vede tutto.

Attenzione ai **link e agli elenchi**: il filtro nasconde le pagine, non il loro testo
altrove. Se una pagina pubblica contiene `[[stipendi]]` o la cita per titolo, chi la
legge vede quel testo (nel grafo il link appare come puntato a una pagina inesistente).
Non citare pagine riservate dal corpo di pagine pubbliche, e soprattutto non farlo in
`index.md` e `overview.md` (§7, §10), che elencano le pagine: o li tieni liberi da
riferimenti a pagine riservate, o marchi anche quei file con `visibilita: riservata`.

**Tag**: prima di inventare un tag nuovo, controlla se esiste già uno
equivalente (`wikiSearch` senza `q`, o scorri `tags:` di pagine simili) e
riusalo — anche se il nome che avresti scelto tu è leggermente diverso
(plurale/singolare, sinonimo). Preferisci il **singolare** per i tag
concettuali, salvo quando il plurale identifica un'entità di codice con quel
nome esatto (es. una classe chiamata `Ordini`) o una collezione (es.
`regole-ordini` per un catalogo di regole). Un tag usato una sola volta non
è un problema in sé (serve comunque da parola chiave per la ricerca
testuale); lo è quando **duplica** — con parola diversa o forma diversa — un
tag già usato altrove per lo stesso concetto: una wiki reale si è già
trovata con coppie come `notifica`/`notifiche`, `posizione-debitoria`/
`posizioni-debitorie`, `transazione`/`transazioni` a indicare la stessa cosa
su pagine diverse, rendendo inutile il filtro per tag esatto. Attenzione
anche al caso opposto: due concetti distinti che condividono una parola non
vanno forzati sotto lo stesso tag solo per assonanza (es. una "notifica" di
dominio inviata a un utente finale vs una "notifica" UI/toast mostrata
nell'interfaccia — restano tag distinti anche se la parola è la stessa).
Rivedi periodicamente (in un LINT) la distribuzione dei tag: un solo tag
usato sulla quasi totalità delle pagine è spesso il nome del progetto/dominio
stesso — non è un errore, ma non serve a filtrare nulla, e non va confuso col
problema dei quasi-duplicati.

Se lavori con un issue tracker (Jira, GitHub Issues, ecc.), **non taggare i
riferimenti ai singoli ticket** (es. `PROJ-1234`): un ticket compare tipicamente
su 1-2 pagine, quindi il tag non raggruppa nulla, e il codice da solo non è
informativo senza aprire il tracker. Il riferimento resta comunque utile **nel
corpo della pagina**, in linea vicino all'affermazione che documenta — è lì
che va, non nel frontmatter.

**Granularità**: una pagina = un solo `tipo` e un solo tema coerente.
Se un argomento contiene sotto-concetti con natura o stato diversi (es. un
aspetto "stabile" e uno ancora "da-rivedere", o un concetto di dominio insieme
al suo modello software), valuta lo split in più pagine linkate invece di
un frontmatter unico che li appiattisce. Frontmatter e contenuto coerenti
rendono `wikiSearch` (filtri per tag/tipo/stato + ranking sul contenuto)
affidabile; una pagina che mescola temi diversi diluisce entrambi.

**Struttura della pagina** (flessibile, adattala al tipo):

1. Titolo `H1` = nome leggibile della pagina
2. Sintesi in 2-4 righe
3. Sezioni di dettaglio
4. `## Riferimenti normativi` quando applicabile (solo per domini regolamentati)
5. `## Collegamenti` con wikilink alle pagine correlate
6. `## Fonti` con riferimenti ai file in `raw/`

**Wikilink**: usa la sintassi Obsidian `[[nome-file]]` o `[[nome-file|testo]]`
per i collegamenti interni. Per link a file in `raw/` usa il path relativo.
Resta la convenzione di questa wiki, ma `wikiGraph` riconosce anche i link
markdown a pagine `.md` (`[testo](altra.md)`, `[testo](/cartella/altra.md#sez)`,
relativi alla pagina o alla radice di `wiki/`): non convertirli se li trovi in
contenuti importati, ma per le pagine nuove usa i wikilink, per coerenza.

**Citazioni**: quando un'affermazione viene da una sorgente, indicala in linea:
`(fonte: raw/analisi-esempio.md)`. Per affermazioni normative/regolamentari,
cita la fonte precisa nel formato standard del tuo dominio (es. un articolo
di legge, una clausola contrattuale, una sezione di uno standard).

---

## 3. Tassonomia di base

Categorie suggerite per orientare il lavoro. Sono un esempio generico:
sostituisci gli elenchi con i concetti/ruoli/processi reali del tuo dominio,
ed espandi man mano che emergono.

- **concetti/** — entità concettuali del dominio: <esempio: per un CRM
  immobiliare sarebbero Immobile, Trattativa, Mandato, Provvigione; per un
  gioco da tavolo, Carta, Turno, Punteggio>.
- **soggetti/** — attori coinvolti: <esempio: Cliente, Agente, Operatore,
  Amministratore — chiunque compia o subisca un'azione nel dominio>.
- **procedure/** — processi operativi: <esempio: onboarding di un cliente,
  chiusura di una trattativa, elaborazione di un rimborso>.
- **normativa/** — riferimenti normativi/regolamentari, se il dominio ne ha
  (leggi, regolamenti, policy interne, standard di settore, sentenze
  rilevanti). Ometti questa cartella se non si applica.
- **modello-dati/** — entità software, attributi, relazioni, stati,
  transizioni, regole di business, vincoli, codifiche.
- **analisi/** — documenti di design, decisioni architetturali, casi limite,
  comparazioni tra soluzioni, domande aperte.
- **architettura/** — documenti trasversali a più servizi dell'ecosistema
  (mappe di sistema, strategie di migrazione, integrazione tra servizi).
  Usa `tipo: analisi` come le altre pagine di analisi: la cartella è solo
  organizzativa, non introduce un valore `tipo` proprio.

---

## 4. Workflow: INGEST

Trigger: l'utente dice "ingerisci [file]" o segnala un nuovo file in `raw/`.
Se l'utente chiede di controllare l'intera cartella `raw/` (es. "ci sono
sorgenti nuove o cambiate?"), usa `wikiListRaw` per ottenere in un colpo
solo filename + checksum attuale di tutti i file, e confrontali con
`wiki/sources.md` invece di chiamare `wikiChecksum` per ognuno.

`raw/` può contenere sottocartelle (es. `raw/verbali/2026-01.md`): `wikiListRaw`
e `wikiReadRaw` le attraversano ricorsivamente, e il filename è sempre il path
relativo completo a `raw/`. Usa le sottocartelle quando file di sorgenti diverse
rischierebbero altrimenti di avere lo stesso nome — il path completo (non il solo
basename) è ciò che identifica la sorgente ovunque venga referenziata (`fonti:`,
`sources.md`, citazioni in linea).

1. **Calcola il checksum** del file con il tool `wikiChecksum` (primi 12 caratteri dello SHA256).
2. **Confronta il checksum con tutte le righe di `wiki/sources.md`** (il matching
   è per **checksum**, non per path/nome file — `wikiListRaw` attraversa `raw/`
   ricorsivamente, e i file possono essere spostati o rinominati in sottocartelle
   diverse mantenendo lo stesso contenuto):
   - Nessuna riga con quel checksum → contenuto nuovo, primo ingest, procedi.
   - Il checksum corrisponde a una riga esistente ma con un path diverso →
     **verifica prima se il vecchio path esiste ancora** in `raw/` (con
     `wikiListRaw`):
     - Il vecchio path non esiste più → il file è stato solo
       spostato/rinominato: **aggiorna la colonna "File"** di quella riga col
       nuovo path, nessuna modifica alle pagine, e fermati segnalando "file
       spostato, nessuna modifica di contenuto rilevata".
     - Il vecchio path esiste ancora → non è uno spostamento ma un
       **duplicato** (stesso contenuto in due path). **Non toccare
       `sources.md`**: segnala all'utente i due path e chiedi se rimuoverne
       uno o registrarli entrambi (in tal caso, una riga per path).
   - Il checksum corrisponde a una riga esistente con lo stesso path →
     avvisa l'utente "file già processato, nessuna modifica rilevata" e
     **fermati** (a meno che l'utente forzi con "forza ingest").
   - Il path esiste già in `sources.md` ma con un checksum diverso →
     file aggiornato, procedi aggiornando quella riga segnalando "file
     aggiornato rispetto all'ultimo ingest".
3. **Se il file è aggiornato (non un primo ingest) e `raw/` è tracciato in
   git**, prima di rileggerlo per intero isola il delta reale. Scegli il
   metodo in base a ciò che hai a disposizione:
   - **Tool `wikiRawDiff`** — disponibile solo se il server MCP `wiki-mcp-api`
     è collegato in una versione che lo include (se non compare tra i tuoi
     tool, non c'è) **e** `git` è installato sulla macchina dove gira il
     server. Passa `filename` e `sinceChecksum` = checksum precedente in
     `sources.md`: trova da solo il commit in cui il file aveva quel contenuto
     e restituisce il diff fino alla versione attuale. Esiti senza diff
     (`unchanged`, `binary`, `untracked`, `no-git`, `baseline-not-found`):
     passa al metodo successivo o alla lettura integrale.
   - **Comandi git a mano** — se non hai il tool ma hai una shell con `git`:
     `git log --oneline -- raw/percorso/file.md`, trova il commit la cui
     versione ha quel checksum (`git show <commit>:raw/percorso/file.md |
sha256sum`) e usa `git diff <commit> -- raw/percorso/file.md`.
   - **Nessuno dei due** (client senza shell e senza il tool, o `git` assente):
     procedi con la lettura integrale del passo 4, confrontando con le pagine
     wiki già scritte.

   Il diff isola esattamente le righe cambiate — molto più preciso ed
   economico del rileggere l'intero file e confrontarlo a mente con quanto già
   scritto nelle pagine wiki, specie su sorgenti lunghe dove il delta reale è
   spesso una minima parte del file. In ogni caso la baseline esiste solo se
   `raw/` viene **committato a fine di ogni ingest**: altrimenti la versione
   ingerita non ha un commit e il diff non è ricostruibile
   (`baseline-not-found`). I binari si marcano `binary` in `.gitattributes`.
   I PDF si rendono diffabili con la riga `*.pdf diff=pdf` in `.gitattributes`
   (il comando di conversione lo fornisce già il server, ma sulla macchina
   dove gira serve `pdftotext`, pacchetto `poppler-utils`; se manca, il tool
   risponde `binary`).

4. **Leggi** la sorgente completa con `wikiReadRaw` (o, se hai isolato il
   delta al passo 3, la sola porzione cambiata con abbastanza contesto per
   capirla).
5. **Discuti** con l'utente i punti chiave (3-7 punti), per allineamento.
6. **Decidi** quali pagine creare e quali aggiornare. Privilegia
   l'aggiornamento di pagine esistenti rispetto alla creazione di duplicati.
7. **Crea/aggiorna le pagine** con `wikiWritePage`:
   - Per ogni concetto/soggetto/procedura/entità nuova → pagina dedicata.
   - Per ogni pagina esistente impattata → integra le nuove informazioni,
     segnalando contraddizioni con `> ⚠ Contraddizione: ...` in linea.
   - Aggiorna cross-reference in entrambe le direzioni.
8. **Aggiorna `wiki/sources.md`** (con `wikiWritePage`) con il checksum e le pagine toccate.
9. **Aggiorna `index.md`** (con `wikiWritePage`) con le nuove pagine e i nuovi link.
10. **Appendi a `log.md`** con `wikiAppendLog` una voce:

    ```md
    ## [YYYY-MM-DD] ingest | nome-file-sorgente

    - Checksum: <sha256-12-chars>
    - Pagine create: [[pagina-1]], [[pagina-2]]
    - Pagine aggiornate: [[pagina-3]], [[pagina-4]]
    - Note: ...
    ```

11. **Riassumi all'utente** cosa è stato fatto, in 5-10 righe.

Un singolo ingest può toccare 5-15 pagine. Se ne toccherebbe di più, **fermati
e chiedi conferma** sullo scope.

---

## 5. Workflow: QUERY

Trigger: l'utente fa una domanda di dominio.

1. **Leggi `index.md`** (con `wikiReadPage`) per un quadro d'insieme, poi usa
   `wikiSearch` (per `q`/`tag`/`tipo`/`stato`) o `wikiListPages` (per
   categoria) per individuare le pagine candidate senza affidarti solo
   all'indice manuale, che può essere disallineato.
2. **Leggi le pagine rilevanti** con `wikiReadPage` (di solito 3-8). Usa lo
   `snippet` restituito da `wikiSearch` per scartare i candidati poco
   pertinenti prima di leggerli per intero.
3. **Sintetizza la risposta** con citazioni esplicite alle pagine wiki e,
   dove rilevante, alle sorgenti `raw/` (consultabili con `wikiReadRaw`).
4. **Proponi all'utente** se la risposta merita di essere filata:
   - come nuova pagina in `analisi/`,
   - come sezione aggiuntiva di una pagina esistente,
   - oppure di non filare nulla.
5. Se l'utente accetta, fila la risposta (`wikiWritePage`) e appendi a
   `log.md` con `wikiAppendLog`:

   ```md
   ## [YYYY-MM-DD] query | breve titolo della domanda

   - Pagine consultate: [[...]]
   - Filata in: [[...]]
   ```

---

## 6. Workflow: LINT

Trigger: l'utente dice "lint" o "controlla la wiki".

Usa `wikiListPages` per ottenere tutte le pagine con frontmatter, `wikiGraph`
per la mappa dei wikilink, e `wikiStatus` per i conteggi per `tipo`/`stato` e
la data di ultimo aggiornamento. Controlla:

1. **Contraddizioni** tra pagine.
2. **Pagine stale**: due segnali distinti, entrambi da controllare:
   - `stato: da-rivedere` in `wikiListPages`/`wikiStatus` (segnale esplicito).
   - Confronta l'insieme dei checksum attuali di tutto `raw/` (via `wikiListRaw`,
     un'unica chiamata) con l'insieme dei checksum registrati in `wiki/sources.md`
     — il confronto è per **checksum**, non per path: un file spostato/rinominato
     ha lo stesso checksum e non va segnalato come "sorgente sparita" + "sorgente
     nuova mai vista", va solo aggiornato il path nella riga esistente (vedi §4,
     punto 2). Solo un checksum effettivamente cambiato rispetto a quello
     registrato per lo stesso contenuto indica una sorgente aggiornata dopo
     l'ultimo ingest: per ogni pagina i cui `fonti` puntano a quella riga, se il
     suo `aggiornato` precede la modifica, la pagina è probabilmente stale.
3. **Orfani**: leggi direttamente il campo `orphans` di `wikiGraph` (già
   esclude `index.md`, `log.md`, `sources.md`, `overview.md`).
4. **Concetti senza pagina**: termini ricorrenti in più pagine ma privi di
   pagina propria.
5. **Cross-reference mancanti**: coppie A/B che dovrebbero linkarsi (verifica
   con il campo `reverse` di `wikiGraph`).
6. **Frontmatter inconsistente**: tag, tipi, date — confronta con `wikiListPages`.
   Per i tag, oltre a valori palesemente sbagliati, controlla la
   distribuzione: pochi tag usati su molte pagine e una lunga coda di tag
   usati una sola volta è normale, ma cerca specificamente **coppie
   quasi-duplicate** (singolare/plurale, sinonimi) che spezzano un cluster
   reale in due — vedi §2 sopra.
7. **Link rotti**: nel campo `reverse` di `wikiGraph`, uno slug presente come
   chiave ma assente tra le pagine reali (`wikiListPages`) è un link (wikilink o
   link markdown a `.md`) che punta a una pagina non ancora creata.
8. **Lacune di copertura**: aree del dominio sotto-documentate.

Produci un report sintetico in `analisi/lint-YYYY-MM-DD.md` e appendi a
`log.md`. **Non correggere automaticamente**: proponi all'utente cosa fixare.

---

## 7. `index.md`

Catalogo navigabile organizzato per categoria. Una riga per pagina, con
breve descrizione e conteggio fonti:

```markdown
# Index

## Concetti

- [[<entita-1>]] — <breve descrizione> (3 fonti)
- [[<entita-2>]] — ...

## Soggetti

- [[<ruolo-1>]] — <breve descrizione> (2 fonti)

## Procedure

- ...

## Normativa

- ...

## Modello dati

- ...

## Analisi

- ...
```

Aggiorna a ogni ingest.

Se la wiki ha pagine `riservata`, **non elencarle qui**: `index.md` è visibile a tutti
e ogni riga che le nomina rivela che esistono (titolo e descrizione compresi). Elencale
in un indice separato marcato `visibilita: riservata` (con i gruppi giusti), oppure
marca `index.md` stesso se è ad accesso ristretto.

---

## 8. `log.md`

Append-only. Formato obbligatorio dell'intestazione voce (per parsabilità):

```md
## [YYYY-MM-DD] <ingest|query|lint|refactor> | <titolo breve>
```

Consultazione rapida da shell:

```shell
grep "^## \[" wiki/log.md | tail -10
```

---

## 9. `sources.md`

Registro delle sorgenti processate. Aggiornato a ogni ingest.

Formato:

```markdown
# Sorgenti processate

| File                   | SHA256 (12 car.) | Ultimo ingest | Pagine toccate             |
| ---------------------- | ---------------- | ------------- | -------------------------- |
| raw/foo.md             | a3f1b2c4d5e6     | 2026-06-28    | [[entita-1]], [[entita-2]] |
| raw/verbali/2026-01.md | b7e2a9c1f0d3     | 2026-06-28    | [[entita-3]]               |
```

- La colonna "File" usa sempre il path completo relativo a `raw/`, sottocartelle
  incluse: è quello a disambiguare eventuali file con lo stesso basename in
  cartelle diverse (es. `raw/verbali/2026-01.md` vs `raw/archivio/2026-01.md`).
- Il checksum è calcolato con `sha256sum` (primi 12 caratteri dell'hash).
- La colonna "Pagine toccate" elenca tutte le pagine wiki che dipendono da
  quella sorgente, anche se aggiunte in ingest successivi.
- Se lo stesso file viene re-ingerito, aggiorna la riga esistente (non aggiungerne una nuova).
- Il path in colonna "File" è solo l'**ultima posizione nota** della sorgente,
  non la sua identità: l'identità per deduplicare (§4, §6) è il **checksum**.
  Se un file viene spostato/rinominato mantenendo lo stesso checksum, aggiorna
  il path in questa colonna invece di aggiungere una riga nuova.
  Se invece due file con lo stesso checksum coesistono in `raw/` (duplicato), ognuno
  ha la propria riga: il checksum da solo non basta a distinguerli, serve il path.

Consultazione rapida da shell:

```shell
grep "raw/" wiki/sources.md
```

---

## 10. `overview.md`

Sintesi corrente del dominio in 1-2 pagine. Aggiornata quando ingest o
analisi cambiano significativamente la comprensione. Non descrivere ogni
dettaglio: copri i concetti chiave, i workflow principali, i punti aperti,
e linka le pagine pertinenti. Come per `index.md` (§7): non citare pagine
riservate in un file che leggono tutti.

---

## 11. Lingua e stile

- **Lingua**: scegli una lingua per contenuti wiki, frontmatter, `log.md` e
  `index.md`, e mantienila coerente in tutto il progetto (qui si esemplifica
  in italiano, ma il criterio vale per qualunque lingua).
- **Terminologia**: usa i termini ufficiali/di uso comune nel tuo dominio,
  non parafrasi generiche. Mantieni un glossario inline nelle pagine
  concetto quando emergono sinonimi.
- **Tono**: tecnico-descrittivo, conciso, neutro. Niente fronzoli.
- **Lunghezza**: pagine concetto/soggetto ~50-200 righe. Pagine procedura
  possono essere più lunghe. Se una pagina supera ~400 righe, valuta lo split.
  Il criterio guida resta comunque la coerenza del frontmatter (§2, Granularità),
  non solo il conteggio righe: una pagina corta ma con temi/stati misti va
  comunque splittata.
- **Riferimenti a fonti normative/regolamentari**: se il dominio ne ha, cita
  nel formato standard del settore (es. articolo di legge, sezione di uno
  standard, clausola contrattuale) — definisci qui la forma canonica e
  usala ovunque nella wiki.
- **Doppia natura del dominio** (se applicabile): molti domini hanno una
  componente "di specifica" (normativa, contrattuale, di business) distinta
  da come il software la implementa. Se è il tuo caso, distingui chiaramente,
  anche nello stesso argomento, tra (a) il concetto di dominio/specifica e
  (b) come il software lo modella. Quando utile, usa due sezioni
  `## Concetto` e `## Modello` nella stessa pagina, oppure due pagine
  separate linkate fra loro.

---

## 12. Divisione di responsabilità

| Layer       | Owner                                      |
| ----------- | ------------------------------------------ |
| `raw/`      | Utente (sola lettura per l'agente)         |
| `wiki/`     | Agente (scrittura completa)                |
| `CLAUDE.md` | Co-evoluto (utente decide, agente propone) |

L'agente **non** modifica `raw/`. Mai. Se serve correggere una sorgente, lo
fa l'utente manualmente.

L'agente **non** modifica `CLAUDE.md` senza chiedere. Può proporre modifiche
quando emergono pattern ricorrenti non coperti dallo schema.

Un agente connesso da **remoto** (HTTP) non scrive mai in `wiki/`: se il server
lo abilita, usa `wikiProposePage`, che apre una pull request da far rivedere a
una persona. La pagina compare nella wiki solo dopo il merge e la
sincronizzazione; all'utente si riporta l'URL della PR, non "ho modificato la
pagina".

---

## 13. Quando chiedere all'utente

Fermati e chiedi quando:

- Una sorgente sembra fuori dominio.
- Un ingest toccherebbe più di 15 pagine.
- Emerge una contraddizione importante con la wiki esistente.
- Stai per creare più di 5 pagine nuove in un colpo solo.
- Lo schema attuale non copre il caso che hai davanti.

Negli altri casi: procedi, riassumi, e l'utente correggerà se serve.
