import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import type { PageWriter } from '../writes.js'

export const wikiAppendLogTool = (writer: PageWriter) =>
  createTool({
    id: 'wikiAppendLog',
    description:
      'Appende una voce formattata a wiki/log.md. La voce deve seguire il formato: "## [YYYY-MM-DD] <tipo> | <titolo>".' +
      (writer.mode === 'remote'
        ? ' Da remoto è un commit sul repository della wiki (serve il permesso di scrittura); se chiudi un ingest, preferisci logEntry di wikiWritePages per avere un solo commit.'
        : ''),
    inputSchema: z.object({
      entry: z.string().describe('Testo della voce di log da appendere'),
    }),
    execute: ({ entry }) => writer.appendLog(entry),
  })
