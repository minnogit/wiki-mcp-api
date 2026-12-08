---
name: wiki-ingest
description: Ingerisce una sorgente di raw/ nella wiki di <dominio>, estraendo concetti e collegandoli alle pagine esistenti. Usa quando l'utente dice "ingerisci", segnala un nuovo file in raw/, chiede se ci sono sorgenti nuove o cambiate, o dice "forza ingest". Richiede i tool di scrittura (stdio).
---

# Ingest nella wiki di <dominio>

La wiki documenta <descrizione del dominio in una riga>. Tu possiedi e mantieni `wiki/`; l'utente cura le sorgenti.

**Non scrivere mai in `raw/`.** Se una sorgente va corretta, lo fa l'utente a mano.

## Procedura

Per controllare tutta la cartella ("ci sono sorgenti nuove o cambiate?") usa `wikiListRaw`: restituisce path e checksum di tutte le sorgenti in una chiamata, ricorsivamente. Confrontali con `wiki/sources.md` invece di chiamare `wikiChecksum` file per file. Il path completo relativo a `raw/`, non il basename, identifica la sorgente in `fonti:`, in `sources.md` e nelle citazioni.

1. **Checksum** della sorgente con `wikiChecksum` (primi 12 caratteri dello SHA256).
2. **Confronto con `sources.md`**, per **checksum** e non per path (i file possono essere spostati o rinominati):
   - nessuna riga con quel checksum: contenuto nuovo, procedi;
   - checksum presente con path diverso: con `wikiListRaw` verifica se **il vecchio path esiste ancora**:
     - non esiste più: file solo spostato. Aggiorna la colonna "File" e fermati ("file spostato, nessuna modifica di contenuto");
     - esiste ancora: **duplicato**. Non toccare `sources.md`: segnala i due path e chiedi se rimuoverne uno o registrarli entrambi (una riga per path);
   - checksum e path identici: "già processato". **Fermati**, a meno che l'utente dica "forza ingest";
   - path presente con checksum diverso: file aggiornato, procedi aggiornando quella riga.
3. **Se è un aggiornamento**, isola il delta reale prima di rileggere tutto: `wikiRawDiff` con `filename` e `sinceChecksum` = checksum registrato in `sources.md`. Esiti senza diff (`unchanged`, `binary`, `untracked`, `no-git`, `baseline-not-found`): prova i comandi git a mano (`git log --oneline -- raw/file`, `git show <commit>:raw/file | sha256sum`, `git diff <commit> -- raw/file`) oppure leggi per intero. La baseline esiste solo se `raw/` è committato a fine di ogni ingest.
4. **Leggi** con `wikiReadRaw` (o la sola parte cambiata, con contesto sufficiente).
5. **Discuti con l'utente** 3-7 punti chiave.
6. **Decidi** quali pagine creare e quali aggiornare: privilegia l'aggiornamento di pagine esistenti ai duplicati.
7. **Scrivi** con `wikiWritePage`: una pagina dedicata per ogni concetto nuovo; per le pagine impattate integra e segnala le contraddizioni in linea con `> ⚠ Contraddizione: ...`; aggiorna i collegamenti in entrambe le direzioni. Formato e regole: `references/convenzioni-pagine.md`.
8. **Aggiorna `sources.md` e `index.md`** (formati in `references/registri.md`) e **appendi a `log.md`** con `wikiAppendLog`.
9. **Riassumi** all'utente in 5-10 righe.

## Quando fermarti e chiedere

- la sorgente sembra fuori dominio;
- l'ingest toccherebbe più di 15 pagine, o ne creerebbe più di 5 nuove;
- emerge una contraddizione importante con la wiki esistente;
- la sorgente sembra contenere segreti o materiale riservato;
- lo schema descritto qui non copre il caso.

<aggiungi i casi propri del dominio>
