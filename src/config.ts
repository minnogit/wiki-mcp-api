import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import type { WikiContext } from './wiki/service.js'

/** Nome della wiki unica quando non c'è WIKI_CONFIG (configurazione storica a variabili d'ambiente). */
export const DEFAULT_WIKI_NAME = 'default'

/** Errore di configurazione: il messaggio è pensato per essere mostrato così com'è all'avvio. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Valori predefiniti del blocco `github` (repository della wiki, condiviso da proposte e scritture). */
export const GITHUB_DEFAULTS = {
  branch: 'main',
  pathPrefix: 'wiki/',
  tokenEnv: 'GITHUB_TOKEN',
  botName: 'wiki-mcp-bot',
  botEmail: 'wiki-mcp-bot@users.noreply.github.com',
  apiUrl: 'https://api.github.com',
} as const

/** Valori predefiniti delle proposte di modifica (blocco `proposals`, vedi `ProposalsConfig`). */
export const PROPOSAL_DEFAULTS = {
  maxContentChars: 100_000,
  maxRationaleChars: 1000,
  maxOpenPulls: 20,
  rateLimitMax: 10,
  rateLimitWindowSeconds: 3600,
} as const

/** Valori predefiniti delle scritture remote (blocco `writes`, vedi `WritesConfig`). */
export const WRITE_DEFAULTS = {
  maxContentChars: 200_000,
  maxFiles: 50,
  maxLogEntryChars: 10_000,
  rateLimitMax: 120,
  rateLimitWindowSeconds: 3600,
} as const

// Un solo carattere di controllo (newline compresi) in questi campi finirebbe in un'intestazione,
// in un'autorità di commit o in un ref git: si accettano solo forme semplici.
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const NO_CONTROL = /^[^\u0000-\u001f\u007f<>]+$/

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
}

// Con `apiUrl` si può puntare a GitHub Enterprise o a un finto server di prova; il token viaggia
// nell'intestazione Authorization, quindi in chiaro (http) solo verso il loopback.
function validApiUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password) return false
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))
  } catch {
    return false
  }
}

const rateLimit = (max: number, windowSeconds: number) => ({
  rateLimitMax: z.number().int().min(1).max(10_000).default(max),
  rateLimitWindowSeconds: z.number().int().min(1).max(86_400).default(windowSeconds),
})

// Il repository GitHub da cui viene la wiki servita: lo usano le proposte (branch + PR) e le
// scritture remote (commit diretto sul branch). Si dichiara una volta sola per wiki.
const GITHUB_SCHEMA = z
  .object({
    repo: z.string().regex(REPO_RE, 'deve avere la forma "proprietario/nome"'),
    // Il branch che il sync (deploy/) porta sul server: base delle proposte, destinazione delle scritture.
    branch: z
      .string()
      .regex(BRANCH_RE, 'non è un nome di branch valido')
      .refine(
        (v) => !v.includes('..') && !v.endsWith('/') && !v.endsWith('.lock'),
        'nome non valido',
      )
      .default(GITHUB_DEFAULTS.branch),
    // Cartella della wiki dentro il repo ("" se le pagine stanno nella radice).
    pathPrefix: z
      .string()
      .default(GITHUB_DEFAULTS.pathPrefix)
      .transform((v) =>
        v
          .trim()
          .replace(/^\.\/+/, '')
          .replace(/^\/+/, ''),
      )
      .refine((v) => !v.split('/').some((seg) => seg === '..'), 'non può contenere ".."')
      .refine((v) => /^[A-Za-z0-9._/-]*$/.test(v), 'può contenere solo lettere, cifre, . _ - e /')
      .transform((v) => (v === '' || v === '.' ? '' : v.replace(/\/+$/, '') + '/')),
    tokenEnv: z
      .string()
      .regex(ENV_NAME_RE, "è il NOME di una variabile d'ambiente, non il token")
      .default(GITHUB_DEFAULTS.tokenEnv),
    botName: z
      .string()
      .min(1)
      .max(100)
      .regex(NO_CONTROL, 'caratteri non ammessi')
      .default(GITHUB_DEFAULTS.botName),
    botEmail: z
      .string()
      .min(3)
      .max(200)
      .regex(NO_CONTROL, 'caratteri non ammessi')
      .default(GITHUB_DEFAULTS.botEmail),
    apiUrl: z
      .string()
      .refine(
        validApiUrl,
        'deve essere un URL https (http solo verso localhost), senza credenziali',
      )
      .transform((v) => v.replace(/\/+$/, ''))
      .default(GITHUB_DEFAULTS.apiUrl),
  })
  .strict()

/** Blocco `github` con i valori predefiniti applicati. Contiene il NOME della variabile del token, mai il token. */
export type GitHubRepoConfig = z.output<typeof GITHUB_SCHEMA>

const PROPOSALS_SCHEMA = z
  .object({
    labels: z
      .array(z.string().min(1).max(50).regex(NO_CONTROL, 'caratteri non ammessi'))
      .max(10)
      .default([]),
    maxContentChars: z
      .number()
      .int()
      .min(100)
      .max(900_000)
      .default(PROPOSAL_DEFAULTS.maxContentChars),
    maxRationaleChars: z
      .number()
      .int()
      .min(10)
      .max(5000)
      .default(PROPOSAL_DEFAULTS.maxRationaleChars),
    // Tetto alle PR di proposta aperte contemporaneamente (conteggio sul repo, max 100).
    maxOpenPulls: z.number().int().min(1).max(100).default(PROPOSAL_DEFAULTS.maxOpenPulls),
    ...rateLimit(PROPOSAL_DEFAULTS.rateLimitMax, PROPOSAL_DEFAULTS.rateLimitWindowSeconds),
  })
  .strict()

const WRITES_SCHEMA = z
  .object({
    // Caratteri massimi di ciascun file scritto.
    maxContentChars: z.number().int().min(100).max(900_000).default(WRITE_DEFAULTS.maxContentChars),
    // File massimi in un solo commit (wikiWritePages).
    maxFiles: z.number().int().min(1).max(500).default(WRITE_DEFAULTS.maxFiles),
    maxLogEntryChars: z
      .number()
      .int()
      .min(100)
      .max(100_000)
      .default(WRITE_DEFAULTS.maxLogEntryChars),
    ...rateLimit(WRITE_DEFAULTS.rateLimitMax, WRITE_DEFAULTS.rateLimitWindowSeconds),
  })
  .strict()

/**
 * Proposte di modifica da remoto per una wiki: blocco `github` (repo, branch base, token...) più
 * blocco `proposals` (limiti), uniti e con i valori predefiniti applicati. `baseBranch` è il
 * `branch` del blocco `github`. Contiene il NOME della variabile d'ambiente del token, mai il token.
 */
export type ProposalsConfig = Omit<GitHubRepoConfig, 'branch'> & {
  baseBranch: string
} & z.output<typeof PROPOSALS_SCHEMA>

/**
 * Scritture remote per una wiki (commit diretto sul branch, vedi src/writes.ts): blocco `github`
 * più blocco `writes` (limiti), uniti e con i valori predefiniti applicati.
 */
export type WritesConfig = GitHubRepoConfig & z.output<typeof WRITES_SCHEMA>

const GROUP_ENTRY = z
  .string()
  .min(1, 'non può essere vuoto')
  .max(200)
  .refine((v) => v.trim() === v, 'non può avere spazi ai bordi')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'caratteri non ammessi')

// Politica di accesso per gruppo (solo JWT). Un elenco assente o vuoto = nessuno (fail-closed).
const ACCESS_SCHEMA = z
  .object({
    read: z.array(GROUP_ENTRY).default([]),
    propose: z.array(GROUP_ENTRY).default([]),
    // Scrittura remota diretta (commit sul branch). Vale solo se il gruppo può anche leggere.
    write: z.array(GROUP_ENTRY).default([]),
  })
  .strict()

/**
 * Accesso per gruppo a una wiki (campo `access` di WIKI_CONFIG), valido per i principal JWT.
 * Le voci sono nomi di gruppo (stringhe libere, non validate contro l'IdP) oppure `"*"`
 * (qualunque principal JWT autenticato).
 */
export type WikiAccess = Omit<z.output<typeof ACCESS_SCHEMA>, 'write'> & {
  /** assente = nessuno (la config validata lo ha sempre, anche vuoto) */
  write?: string[]
}

// `name` finisce nell'URL (`/mcp/<name>`): niente maiuscole, punti o altro che richieda escape.
const WIKI_ENTRY_SCHEMA = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9-]+$/, 'può contenere solo lettere minuscole, cifre e trattini ([a-z0-9-])'),
    wikiPath: z.string().min(1, 'non può essere vuoto'),
    rawPath: z.string().min(1, 'non può essere vuoto').optional(),
    skillsPath: z.string().min(1, 'non può essere vuoto').optional(),
    domain: z.string().optional(),
    tz: z
      .string()
      .refine(isValidTimeZone, 'non è un fuso IANA valido (es. "Europe/Rome")')
      .optional(),
    github: GITHUB_SCHEMA.optional(),
    proposals: PROPOSALS_SCHEMA.optional(),
    writes: WRITES_SCHEMA.optional(),
    access: ACCESS_SCHEMA.optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    for (const field of ['proposals', 'writes'] as const) {
      if (entry[field] && !entry.github) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `richiede il blocco "github" (repository della wiki)`,
        })
      }
    }
  })

const WIKI_CONFIG_SCHEMA = z
  .array(WIKI_ENTRY_SCHEMA)
  .min(1, 'deve elencare almeno una wiki')
  .superRefine((entries, ctx) => {
    const seen = new Set<string>()
    entries.forEach((entry, index) => {
      if (seen.has(entry.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'name'],
          message: `nome duplicato "${entry.name}": deve essere univoco`,
        })
      }
      seen.add(entry.name)
    })
  })

function proposalsConfig(
  github: GitHubRepoConfig,
  proposals: z.output<typeof PROPOSALS_SCHEMA>,
): ProposalsConfig {
  const { branch, ...repo } = github
  return { ...repo, baseBranch: branch, ...proposals }
}

/**
 * Valida il contenuto (già parsato da JSON) di un file WIKI_CONFIG e lo trasforma in contesti.
 * I percorsi relativi si risolvono rispetto a `baseDir` (la cartella del file di configurazione).
 */
export function parseWikiConfig(data: unknown, baseDir: string): WikiContext[] {
  const result = WIKI_CONFIG_SCHEMA.safeParse(data)
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.length ? i.path.join('.') : '(radice)'}: ${i.message}`)
      .join('\n')
    throw new ConfigError(`WIKI_CONFIG non valido:\n${issues}`)
  }
  return result.data.map((entry) => ({
    name: entry.name,
    wikiDir: path.resolve(baseDir, entry.wikiPath),
    rawDir: entry.rawPath ? path.resolve(baseDir, entry.rawPath) : undefined,
    ...(entry.skillsPath ? { skillsDir: path.resolve(baseDir, entry.skillsPath) } : {}),
    domain: entry.domain?.trim() || undefined,
    tz: entry.tz,
    ...(entry.github && entry.proposals
      ? { proposals: proposalsConfig(entry.github, entry.proposals) }
      : {}),
    ...(entry.github && entry.writes ? { writes: { ...entry.github, ...entry.writes } } : {}),
    ...(entry.access ? { access: entry.access } : {}),
  }))
}

/** Legge e valida il file WIKI_CONFIG. */
export function loadWikiConfigFile(file: string): WikiContext[] {
  const full = path.resolve(file)
  let text: string
  try {
    text = fs.readFileSync(full, 'utf-8')
  } catch (e) {
    throw new ConfigError(`WIKI_CONFIG: impossibile leggere ${full}: ${(e as Error).message}`)
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (e) {
    throw new ConfigError(`WIKI_CONFIG: ${full} non è JSON valido: ${(e as Error).message}`)
  }
  return parseWikiConfig(data, path.dirname(full))
}

/**
 * Elenco delle wiki configurate. Con WIKI_CONFIG si legge il file (e WIKI_PATH, RAW_PATH,
 * WIKI_DOMAIN, WIKI_TZ vengono ignorate: ogni wiki porta i suoi valori). Senza, c'è una sola
 * wiki chiamata `default`, configurata come sempre da quelle variabili.
 */
export function loadWikis(env: NodeJS.ProcessEnv = process.env): WikiContext[] {
  const configFile = env.WIKI_CONFIG?.trim()
  if (configFile) return loadWikiConfigFile(configFile)
  return [
    {
      name: DEFAULT_WIKI_NAME,
      wikiDir: path.resolve(env.WIKI_PATH || './wiki'),
      rawDir: path.resolve(env.RAW_PATH || './raw'),
      ...(env.WIKI_SKILLS_PATH?.trim()
        ? { skillsDir: path.resolve(env.WIKI_SKILLS_PATH.trim()) }
        : {}),
      domain: env.WIKI_DOMAIN?.trim() || undefined,
      tz: env.WIKI_TZ || undefined,
    },
  ]
}

/**
 * Sceglie la wiki di un processo stdio. Senza `name` va bene solo se ce n'è una sola;
 * con più wiki bisogna dirlo (WIKI_NAME), altrimenti l'agente lavorerebbe sulla wiki sbagliata.
 */
export function selectWiki(wikis: WikiContext[], name?: string): WikiContext {
  const wanted = name?.trim()
  const names = wikis.map((w) => w.name).join(', ')
  if (!wanted) {
    if (wikis.length === 1) return wikis[0]
    throw new ConfigError(
      `Ci sono ${wikis.length} wiki configurate (${names}): indica quale servire con WIKI_NAME.`,
    )
  }
  const found = wikis.find((w) => w.name === wanted)
  if (!found) {
    throw new ConfigError(
      `WIKI_NAME="${wanted}" non corrisponde a nessuna wiki (disponibili: ${names}).`,
    )
  }
  return found
}
