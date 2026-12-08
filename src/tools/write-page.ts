import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import type { PageWriter } from '../writes.js'

// Descrizione comune a wikiWritePage e wikiWritePages: frontmatter e concorrenza.
export const FRONTMATTER_RULES =
  'Il frontmatter YAML è validato: tipo (uno tra concetto|soggetto|procedura|normativa|entita|analisi), tags (almeno uno), fonti (array, anche vuoto), ' +
  'aggiornato (formato YYYY-MM-DD) e stato (bozza|stabile|da-rivedere) sono tutti obbligatori, altrimenti la scrittura fallisce con un errore descrittivo. ' +
  'Opzionali, per i permessi di lettura: visibilita (pubblica|interna|riservata) e gruppi (lista di nomi di gruppo, contano solo con riservata). ' +
  'Eccezione: index.md, sources.md e overview.md nella radice della wiki non richiedono frontmatter (se dichiarano visibilita/gruppi, quei due campi sono validati). ' +
  'log.md non si scrive qui: si aggiorna solo in coda (wikiAppendLog, o logEntry di wikiWritePages).'

export function concurrencyRules(writer: PageWriter): string {
  return writer.mode === 'remote'
    ? 'Concorrenza: per modificare una pagina esistente passa baseChecksum = il campo checksum restituito da wikiReadPage; per creare una pagina nuova omettilo. ' +
        'Se la pagina è cambiata nel frattempo (o esiste già e manca baseChecksum) la risposta è error "conflict" con il checksum attuale: rileggi la pagina, rifai la modifica sulla versione nuova e riscrivi. ' +
        'La scrittura è un commit sul repository della wiki ed è visibile subito ai tool di lettura. Serve il permesso di scrittura su questa wiki.'
    : 'baseChecksum (facoltativo) = il campo checksum di wikiReadPage: se presente e il file è cambiato nel frattempo la scrittura non avviene (error "conflict").'
}

export const BASE_CHECKSUM = z
  .string()
  .optional()
  .describe(
    'Checksum (12 caratteri) della versione letta, dal campo checksum di wikiReadPage. Ometti per una pagina nuova.',
  )

export const wikiWritePageTool = (writer: PageWriter) =>
  createTool({
    id: 'wikiWritePage',
    description:
      'Crea o aggiorna una pagina nella wiki. Scrive SOLO in wiki/, mai in raw/. Il path è relativo alla directory wiki, es. "concetti/nuova-pagina.md". ' +
      FRONTMATTER_RULES +
      ' ' +
      concurrencyRules(writer) +
      ' Per più pagine insieme usa wikiWritePages.',
    inputSchema: z.object({
      path: z.string().describe('Path relativo alla wiki dir, es. "concetti/verbale.md"'),
      content: z
        .string()
        .describe('Contenuto Markdown completo della pagina, incluso frontmatter YAML'),
      baseChecksum: BASE_CHECKSUM,
    }),
    execute: ({ path, content, baseChecksum }) =>
      writer.write([{ path, content, ...(baseChecksum === undefined ? {} : { baseChecksum }) }]),
  })
