import * as fs from 'node:fs'
import { MCPServer, type MCPServerSkills } from '@mastra/mcp'
import type { WikiService } from './wiki/service.js'
import { DEFAULT_WIKI_NAME } from './config.js'
import { auditTools, type ExecutableTool } from './audit.js'
import { METRIC } from './metrics.js'
import type { Logger } from './log.js'
import { telemetry as processTelemetry, type Telemetry } from './telemetry.js'
import { wikiSearchTool } from './tools/search.js'
import { wikiReadPageTool } from './tools/read-page.js'
import { wikiListPagesTool } from './tools/list-pages.js'
import { wikiWritePageTool } from './tools/write-page.js'
import { wikiAppendLogTool } from './tools/append-log.js'
import { wikiWritePagesTool } from './tools/write-pages.js'
import { createLocalWriter, type PageWriter } from './writes.js'
import { wikiListRawTool, wikiReadRawTool } from './tools/read-raw.js'
import { wikiRawDiffTool } from './tools/raw-diff.js'
import { wikiChecksumTool } from './tools/checksum.js'
import { wikiGraphTool } from './tools/graph.js'
import { wikiStatusTool } from './tools/status.js'
import { wikiProposePageTool } from './tools/propose-page.js'
import type { Proposer } from './proposals.js'
import { createSkillsFilesystem } from './skills.js'

// Regola di fondo: il server HTTP NON scrive mai sul filesystem che serve. Il checkout remoto è
// di sola lettura (deploy/: `ReadOnlyPaths`, e il sync lo riallinea al repo con `reset --hard`),
// e la verità della wiki è il repository git. Ci sono quindi tre modi di modificare la wiki:
//
// - stdio (buildServer): wikiWritePage / wikiWritePages / wikiAppendLog scrivono sul clone locale
//   di chi esegue l'agente (createLocalWriter). Attribuzione e revisione le dà il clone: il commit è
//   di chi lavora, con la sua identità git, e il diff si rivede prima del commit.
// - HTTP, scrittura diretta (buildRemoteServer con `writer`, wiki con `github` + `writes`): gli
//   stessi tre tool fanno un COMMIT sul branch del repo tramite l'API git di GitHub
//   (src/writes.ts), mai una scrittura su file. Garanzie: permesso esplicito `write` del principal;
//   attribuzione nel trailer `Written-by` del commit e nell'audit; concorrenza ottimistica per file
//   (`baseChecksum`, conflitto invece di sovrascrivere); stessi permessi di pagina della lettura
//   («nascosta = inesistente» anche in scrittura). Il sync porta il commit al checkout; nel
//   frattempo la sovrapposizione in memoria del service mostra la nuova versione.
// - HTTP, proposta (wikiProposePage, wiki con `github` + `proposals`): branch + pull request che
//   una persona rivede e unisce (src/proposals.ts). Per chi non deve scrivere direttamente.
//
// Un tool nuovo che modifica la wiki deve stare in uno di questi tre percorsi: mai un tool remoto
// che scrive sul checkout servito.
//
// I tool di sola lettura si dividono in due gruppi. Quelli sulle pagine leggono solo wiki/.
// Quelli sulle sorgenti toccano raw/: servono all'INGEST, che è un lavoro locale, e da remoto
// darebbero accesso a tutto ciò che sta in rawDir (bozze comprese, se la cartella le contiene)
// e alla sua storia git (wikiRawDiff). wikiChecksum è tra le sorgenti perché controlla anche
// raw/: senza i tool di lettura resterebbe un modo per sapere se un file esiste e qual è il suo hash.
//
// Ogni wiki ha il proprio service (e quindi i propri tool, che sono factory sul service) e il
// proprio MCPServer: i tool NON prendono un parametro `wiki`, è l'endpoint a scegliere la wiki.
// Una wiki senza rawDir non monta i tool sulle sorgenti in nessun trasporto.
function wikiReadTools(svc: WikiService) {
  return {
    wikiSearch: wikiSearchTool(svc),
    wikiReadPage: wikiReadPageTool(svc),
    wikiListPages: wikiListPagesTool(svc),
    wikiGraph: wikiGraphTool(svc),
    wikiStatus: wikiStatusTool(svc),
  }
}

function sourceTools(svc: WikiService) {
  return {
    wikiListRaw: wikiListRawTool(svc),
    wikiReadRaw: wikiReadRawTool(svc),
    wikiRawDiff: wikiRawDiffTool(svc),
    wikiChecksum: wikiChecksumTool(svc),
  }
}

function writeTools(writer: PageWriter) {
  return {
    wikiWritePage: wikiWritePageTool(writer),
    wikiWritePages: wikiWritePagesTool(writer),
    wikiAppendLog: wikiAppendLogTool(writer),
  }
}

// L'accesso HTTP serve di default solo le pagine. MCP_HTTP_EXPOSE_RAW=true (valore esatto,
// niente "1" o "TRUE") monta anche i tool sulle sorgenti: va scelto solo se la cartella raw
// di ogni wiki contiene materiale che può essere letto da chiunque abbia il token.
export function rawOverHttp(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_HTTP_EXPOSE_RAW === 'true'
}

// Il server è domain-agnostic: la riga che descrive *quale* dominio documenta la
// wiki collegata arriva dal contesto (WIKI_DOMAIN, o `domain` in WIKI_CONFIG). Senza
// di essa il client riceverebbe la descrizione del dominio sbagliato non appena si
// serve una seconda wiki con lo stesso binario.
const DEFAULT_DOMAIN_LINE =
  'Questa wiki documenta un dominio di conoscenza mantenuto come pagine markdown. Il dominio specifico è descritto nel CLAUDE.md della wiki collegata (accanto a wiki/).'

// I nomi qui devono combaciare con le CHIAVI degli oggetti `tools` sopra (camelCase):
// è la chiave, non il campo `id` del tool, a diventare il nome esposto via MCP.
// `sources` dice se i tool sulle sorgenti sono disponibili: senza, l'INGEST e le regole su raw/
// non vanno descritti al client, che non potrebbe seguirli.
function buildInstructions(
  domain: string | undefined,
  {
    sources,
    proposals = false,
    writes = 'local',
  }: { sources: boolean; proposals?: boolean; writes?: 'local' | 'remote' | 'none' },
): string {
  return [
    domain ?? DEFAULT_DOMAIN_LINE,
    '',
    'Workflow principali:',
    ...(sources
      ? [
          '- INGEST: usa wikiListRaw, wikiReadRaw, wikiRawDiff, wikiChecksum, wikiWritePage/wikiWritePages, wikiAppendLog. Se un raw già ingerito ha un checksum diverso da quello in sources.md, chiama wikiRawDiff (con sinceChecksum = checksum registrato in sources.md per quel file) e aggiorna le pagine in base al delta, senza riscrivere da zero; con esiti unchanged/binary/untracked/no-git/baseline-not-found ripiega su checksum e wikiReadRaw',
        ]
      : []),
    '- QUERY: leggi prima wikiReadPage("index") per individuare le pagine candidate, poi usa wikiSearch, wikiReadPage, wikiListPages',
    '- LINT: usa wikiListPages, wikiGraph, wikiStatus',
    '',
    'Regole:',
    ...(writes === 'none'
      ? []
      : [
          '- wikiWritePage/wikiWritePages scrivono SOLO in wiki/, mai in raw/; log.md solo in coda (wikiAppendLog o logEntry)',
          '- validano il frontmatter (tipo/tags/fonti/aggiornato/stato); index.md, sources.md e overview.md ne sono esenti',
          '- ogni pagina letta con wikiReadPage ha un campo checksum: passalo come baseChecksum quando la riscrivi',
        ]),
    ...(writes === 'remote'
      ? [
          '- qui la scrittura è un commit sul repository della wiki: per modificare una pagina esistente baseChecksum è obbligatorio (ometterlo vale solo per le pagine nuove); se la risposta è error "conflict" rileggi la pagina, rifai la modifica e riscrivi. Più pagine insieme (es. chiusura di un ingest) = un solo commit con wikiWritePages. Serve il permesso di scrittura su questa wiki: senza, i tool rispondono con un rifiuto',
        ]
      : []),
    ...(sources ? ['- wikiReadRaw e wikiRawDiff sono read-only'] : []),
    '- I path delle pagine sono relativi alla wiki dir (es. "concetti/verbale.md")',
    ...(proposals
      ? [
          "- wikiProposePage NON modifica la wiki: apre una pull request nel repository, che una persona rivede e unisce; la modifica compare qui solo dopo il merge e la sincronizzazione. Usalo quando devi creare o correggere una pagina: rileggi prima la pagina (wikiReadPage), proponi il contenuto COMPLETO con frontmatter valido e una motivazione breve. Riporta all'utente l'URL della PR (prUrl) e dì che è in attesa di revisione, non che la modifica è stata applicata",
          '- con wikiProposePage non puoi cambiare visibilita/gruppi di una pagina esistente, né proporre pagine riservate che non puoi leggere; i file index.md, log.md, sources.md e overview.md non sono proponibili; ci sono limiti di frequenza per utente',
        ]
      : []),
    '- alcune pagine possono essere riservate ad altri gruppi (frontmatter visibilita/gruppi): se non sono permesse al tuo accesso non compaiono in nessun tool e wikiReadPage risponde come per una pagina inesistente',
  ].join('\n')
}

// Le wiki con nome diverso da `default` aggiungono il nome a id e titolo, per distinguerle
// quando un client ne collega più d'una; `default` resta com'era prima del multi-wiki.
function labels(svc: WikiService): { suffixId: string; suffixName: string } {
  const { name } = svc.context
  return name === DEFAULT_WIKI_NAME
    ? { suffixId: '', suffixName: '' }
    : { suffixId: `-${name}`, suffixName: ` [${name}]` }
}

// Ogni tool registrato passa da `auditTools`: audit e metriche sono qui, in un punto solo, e i file
// dei tool restano wrapper sottili. Il nome usato è la chiave dell'oggetto (il nome MCP).
function audited<T extends Record<string, ExecutableTool>>(
  svc: WikiService,
  tools: T,
  tel: Telemetry,
): T {
  return auditTools(tools, {
    wiki: svc.context.name,
    auditor: tel.auditor,
    metrics: tel.metrics,
    queryMaxChars: tel.queryMaxChars,
  })
}

/** Espone il numero di pagine in cache come gauge `wiki_mcp_wiki_pages{wiki}`, calcolato allo scrape. */
export function registerWikiGauge(svc: WikiService, tel: Telemetry = processTelemetry()): void {
  tel.metrics.addGauge(
    METRIC.wikiPages,
    'Pagine della wiki (dalla cache del service)',
    async () => [{ labels: { wiki: svc.context.name }, value: (await svc.getAllPages()).length }],
  )
}

// Skill della wiki (estensione MCP Skills): montate solo se la wiki ha una cartella `skillsDir`,
// su stdio e su HTTP (sono testo di sola lettura, vedi src/skills.ts). Senza, il server è identico.
// Se la cartella è configurata ma non esiste (o non è una cartella) non si monta nulla e si
// avvisa all'avvio: `skills/list` risponderebbe con un errore ENOENT a ogni richiesta, mentre i
// tool funzionano. Così una skillsDir ancora da creare non dà errori a runtime.
export function skillsOption(svc: WikiService, logger: Logger): { skills?: MCPServerSkills } {
  const dir = svc.context.skillsDir
  if (!dir) return {}
  let ok = false
  try {
    ok = fs.statSync(dir).isDirectory()
  } catch {
    ok = false
  }
  if (!ok) {
    logger.warn('skills-dir-missing', {
      wiki: svc.context.name,
      path: dir,
      msg: 'WIKI_SKILLS_PATH/skillsPath non è una cartella esistente: le skill non sono servite',
    })
    return {}
  }
  return { skills: { files: createSkillsFilesystem(dir) } }
}

// Server completo (lettura + scrittura), esposto solo via stdio locale (src/stdio.ts).
export function buildServer(svc: WikiService, tel: Telemetry = processTelemetry()): MCPServer {
  const sources = svc.context.rawDir !== undefined
  const { suffixId, suffixName } = labels(svc)
  return new MCPServer({
    id: `wiki-mcp${suffixId}`,
    name: `LLM Wiki MCP Server${suffixName}`,
    version: '0.1.0',
    description: 'Ponte MCP tra agenti AI e una wiki di dominio in markdown',
    // Client 2025 (initialize + sessione, es. Claude Code/VS Code/Cursor) serviti senza sessione.
    legacy: 'stateless',
    ...skillsOption(svc, tel.logger),
    instructions: buildInstructions(svc.context.domain, { sources }),
    tools: audited(
      svc,
      {
        ...wikiReadTools(svc),
        ...(sources ? sourceTools(svc) : {}),
        ...writeTools(createLocalWriter(svc)),
      },
      tel,
    ),
  })
}

// Server remoto, esposto via HTTP (src/http.ts), uno per wiki. Di base è di sola lettura.
// Con `writer` (la wiki ha `github` + `writes` e il token GitHub) monta anche wikiWritePage,
// wikiWritePages e wikiAppendLog, che fanno commit sul repo (mai scritture su file); sono montati
// per tutti e rifiutano chi non ha il permesso `write`. Con `proposer` monta wikiProposePage, che
// apre una pull request da rivedere (vedi il commento di design in cima).
// Senza MCP_HTTP_EXPOSE_RAW (o se la wiki non ha rawDir) non include nemmeno i tool sulle
// sorgenti. `exposeRaw` è esplicito per i test; di default si legge l'ambiente.
export function buildRemoteServer(
  svc: WikiService,
  {
    exposeRaw = rawOverHttp(),
    telemetry: tel = processTelemetry(),
    proposer,
    writer,
  }: {
    exposeRaw?: boolean
    telemetry?: Telemetry
    proposer?: Proposer
    writer?: PageWriter
  } = {},
): MCPServer {
  if (writer && writer.mode !== 'remote')
    throw new Error('buildRemoteServer accetta solo uno scrittore remoto (commit sul repo)')
  const sources = exposeRaw && svc.context.rawDir !== undefined
  const { suffixId, suffixName } = labels(svc)
  const missing = [
    ...(writer ? [] : ['wikiWritePage', 'wikiWritePages', 'wikiAppendLog']),
    ...(sources ? [] : ['wikiListRaw', 'wikiReadRaw', 'wikiRawDiff', 'wikiChecksum']),
  ]
  const note = [
    writer
      ? 'Questa istanza può modificare la wiki: le scritture sono commit sul repository della wiki, per chi ha il permesso di scrittura.'
      : 'Questa istanza è di sola lettura.',
    missing.length > 0 ? `Non disponibili qui: ${missing.join(', ')}.` : '',
    proposer
      ? writer
        ? 'Chi non ha il permesso di scrittura può proporre modifiche con wikiProposePage (pull request da rivedere).'
        : 'Le modifiche si possono solo proporre con wikiProposePage (pull request da rivedere), mai applicare direttamente.'
      : '',
  ]
    .filter(Boolean)
    .join(' ')
  return new MCPServer({
    id: `${writer ? 'wiki-mcp-remote' : 'wiki-mcp-readonly'}${suffixId}`,
    name: `LLM Wiki MCP Server (${writer ? 'remote' : 'read-only'})${suffixName}`,
    version: '0.1.0',
    description: writer
      ? 'Ponte MCP remoto verso una wiki di dominio in markdown, con scrittura tramite commit'
      : 'Ponte MCP di sola lettura verso una wiki di dominio in markdown',
    // Client 2025 (initialize + sessione, es. Claude Code/VS Code/Cursor) serviti senza sessione.
    legacy: 'stateless',
    ...skillsOption(svc, tel.logger),
    instructions: `${buildInstructions(svc.context.domain, {
      sources,
      proposals: proposer !== undefined,
      writes: writer ? 'remote' : 'none',
    })}\n\n${note}`,
    tools: audited(
      svc,
      {
        ...wikiReadTools(svc),
        ...(sources ? sourceTools(svc) : {}),
        ...(writer ? writeTools(writer) : {}),
        ...(proposer ? { wikiProposePage: wikiProposePageTool(proposer) } : {}),
      },
      tel,
    ),
  })
}
