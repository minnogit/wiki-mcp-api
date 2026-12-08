import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import type { PageWriter } from '../writes.js'
import { BASE_CHECKSUM, FRONTMATTER_RULES, concurrencyRules } from './write-page.js'

export const wikiWritePagesTool = (writer: PageWriter) =>
  createTool({
    id: 'wikiWritePages',
    description:
      'Crea o aggiorna più pagine della wiki in una sola operazione, con una voce di log facoltativa: è il modo di chiudere un INGEST (pagine nuove e modificate, index.md, sources.md, overview.md, voce in log.md). ' +
      (writer.mode === 'remote'
        ? 'Da remoto è UN commit: o passano tutte le pagine o nessuna (un conflitto su una sola blocca tutto). '
        : 'In locale tutte le pagine sono validate e confrontate con baseChecksum prima di scriverne una. ') +
      FRONTMATTER_RULES +
      ' ' +
      concurrencyRules(writer) +
      (writer.limits
        ? ` Limiti: al massimo ${writer.limits.maxFiles} pagine per chiamata, ${writer.limits.maxContentChars} caratteri per pagina, ${writer.limits.maxLogEntryChars} per la voce di log.`
        : ''),
    inputSchema: z.object({
      pages: z
        .array(
          z.object({
            path: z.string().describe('Path relativo alla wiki dir, es. "concetti/verbale.md"'),
            content: z
              .string()
              .describe('Contenuto Markdown completo della pagina, incluso frontmatter YAML'),
            baseChecksum: BASE_CHECKSUM,
          }),
        )
        .describe('Pagine da scrivere (contenuto completo di ciascuna)'),
      logEntry: z
        .string()
        .optional()
        .describe(
          'Voce da aggiungere in coda a log.md, formato "## [YYYY-MM-DD] <tipo> | <titolo>"',
        ),
      message: z
        .string()
        .optional()
        .describe('Oggetto breve del commit (solo da remoto; facoltativo)'),
    }),
    execute: ({ pages, logEntry, message }) =>
      writer.write(
        pages.map((p) => ({
          path: p.path,
          content: p.content,
          ...(p.baseChecksum === undefined ? {} : { baseChecksum: p.baseChecksum }),
        })),
        {
          ...(logEntry === undefined ? {} : { logEntry }),
          ...(message === undefined ? {} : { message }),
        },
      ),
  })
