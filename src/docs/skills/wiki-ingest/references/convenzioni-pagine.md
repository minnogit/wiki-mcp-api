# Convenzioni delle pagine

## Naming

`kebab-case` nella lingua scelta per la wiki. Esempi: `<entita-principale>.md`, `<azione-chiave>.md`. Niente abbreviazioni, salvo quelle d'uso comune nel dominio.

## Frontmatter YAML

```yaml
---
tipo: concetto | soggetto | procedura | normativa | entita | analisi
tags: [<tag-1>, <tag-2>]
fonti: [raw/nome-file-1.md, raw/nome-file-2.md]
aggiornato: YYYY-MM-DD
stato: bozza | stabile | da-rivedere
---
```

`wikiWritePage` valida il frontmatter. I valori di `tipo` sono un punto di partenza: togli `normativa` se il dominio non ha aspetti regolamentari, aggiungine altri se servono, restando coerente nel tempo. `stato` descrive la maturità della **pagina**, non delle fonti.

## Permessi di lettura (opzionali)

Se la wiki è servita da remoto con permessi per pagina, due campi decidono chi vede la pagina:

```yaml
visibilita: pubblica | interna | riservata
gruppi: [hr, legal] # solo con visibilita: riservata
```

Una pagina non permessa è **invisibile** a chi non la può vedere. Non citare pagine riservate dal corpo di pagine pubbliche, né in `index.md` e `overview.md`.

## Tag

Prima di inventarne uno, cerca se ne esiste uno equivalente (`wikiSearch` senza `q`, o i `tags:` di pagine simili) e riusalo anche se il nome è leggermente diverso. Preferisci il singolare per i tag concettuali. Il danno è nei **quasi-duplicati** (singolare/plurale, sinonimi) che spezzano un cluster reale e rendono inutile il filtro per tag. Caso opposto: due concetti distinti che condividono una parola non vanno forzati sotto lo stesso tag.

Un tag serve a **raggruppare** pagine per cercarle e per il lint, non a descriverne il contenuto: lo fanno titolo e testo. Per questo:

- Scegli i tag da un **elenco chiuso** (un file di riferimento della wiki, per esempio `references/vocabolario-tag.md`), con 2-6 tag per pagina. Un tag nuovo entra nell'elenco solo se serve ad almeno 3 pagine; prima, il dettaglio resta nel corpo.
- Non usare come tag nomi di campi, metodi, variabili, file o ticket (`id_prov`, `getTotale`, `PROJ-1234`): il riferimento va nel corpo, vicino all'affermazione. Non usare nemmeno un tag che ripete il titolo.
- Non usare un tag di marca che sta su quasi tutte le pagine (il nome del prodotto o della wiki): non discrimina.
- I tag contano per la ricerca: `wikiSearch` li pesa 3 volte il corpo e il filtro per tag è un match esatto. Un tag tolto dalla pagina va quindi sostituito solo se il termine non resta nel titolo o nel testo.

<aggiungi le regole sui tag proprie del dominio, per esempio quelle sui riferimenti ai ticket>

Una wiki che non controlla i tag ne accumula molti usati una volta sola, e il filtro per tag smette di servire.

## Granularità

Una pagina = un solo `tipo` e un solo tema coerente. Se un argomento mescola aspetti con natura o stato diversi, valuta lo split in pagine linkate.

## Struttura

1. Titolo `H1` = nome leggibile
2. Sintesi in 2-4 righe
3. Sezioni di dettaglio
4. `## Collegamenti` con wikilink alle pagine correlate
5. `## Fonti` con i file di `raw/`

**Wikilink**: `[[nome-file]]` o `[[nome-file|testo]]`. `wikiGraph` riconosce anche i link markdown a pagine `.md`; per le pagine nuove usa i wikilink, per coerenza.

**Citazioni in linea**: `(fonte: raw/nome-file.md)`.

## Tassonomia delle cartelle

<descrivi qui le cartelle di `wiki/` con un esempio per ciascuna: `concetti/`, `soggetti/`, `procedure/`, `normativa/`, `modello-dati/`, `analisi/`, `architettura/` (con `tipo: analisi`, la cartella è solo organizzativa)>

Le cartelle si creano quando servono; non crearne di vuote.

## Lingua e stile

<lingua>. Tono tecnico-descrittivo, conciso, neutro. Pagine concetto ~50-200 righe; oltre ~400 valuta lo split.
