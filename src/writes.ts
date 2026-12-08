import matter from 'gray-matter'
import { annotateAudit, markDenied, type DeniedReason } from './audit.js'
import { canWriteWiki, currentPrincipal, type Principal } from './auth.js'
import { ConfigError, type WritesConfig } from './config.js'
import {
  GitHubError,
  createGitHubClient,
  type GitHubApi,
  type GitHubErrorKind,
  type RemoteFileWithChecksum,
} from './github.js'
import { FailureRateLimiter } from './http-auth.js'
import { shortError, type Logger } from './log.js'
import { METRIC, type WriteOutcome } from './metrics.js'
import { PATH_DENIED_MESSAGE, pathProblem } from './proposals.js'
import { oneLine, writeCommitMessage } from './proposal-text.js'
import { telemetry as processTelemetry, type Telemetry } from './telemetry.js'
import {
  ADMIN_GROUP,
  accessSignature,
  authorize,
  canWrite,
  parseAccess,
  type ParsedAccess,
} from './wiki/access.js'
import {
  WriteConflict,
  sha12,
  validateFrontmatter,
  type PageWrite,
  type WikiService,
} from './wiki/service.js'

// Scrittura remota diretta. Il server HTTP non scrive MAI sul filesystem che serve (il checkout è
// di sola lettura e il sync di deploy/ lo riallinea al repo con `reset --hard`): una scrittura
// remota è un commit sul branch del repository della wiki, fatto con l'API git di GitHub. Il sync
// porta poi il commit al server; nel frattempo la sovrapposizione in memoria del service
// (`rememberRemote`) fa vedere la nuova versione a chi legge.
//
// Concorrenza ottimistica, per file: chi modifica una pagina esistente manda il `baseChecksum`
// della versione che ha letto; se sul branch la pagina è diversa la scrittura non avviene
// (`conflict`). Una pagina nuova si crea senza `baseChecksum` e solo se non esiste. Il commit
// si aggiunge al branch senza forzare: se nel frattempo il branch è avanzato si rifà tutto sul
// nuovo stato, e se i file in gioco non sono cambiati il commit passa al tentativo successivo.

/** Tentativi di aggiornare il branch quando avanza fra lettura e scrittura. */
const MAX_ATTEMPTS = 4

const WRITE_DENIED_MESSAGE = 'Non hai il permesso di scrivere su questa wiki.'
const LOG_FILE = 'log.md'
const CHECKSUM_RE = /^[0-9a-f]{12}$/i

const GITHUB_MESSAGES: Record<GitHubErrorKind, string> = {
  auth: 'Il server non riesce a scrivere nel repository della wiki: avvisa chi lo gestisce.',
  'not-found': 'Repository o branch della wiki non trovato: avvisa chi gestisce il server.',
  conflict: 'La wiki è cambiata nel frattempo: rileggi le pagine e riprova.',
  protected:
    'Il branch della wiki è protetto e non accetta commit diretti: avvisa chi gestisce il server (o usa wikiProposePage, se disponibile).',
  validation: 'GitHub ha rifiutato la scrittura.',
  'rate-limit': 'GitHub sta limitando le richieste: riprova più tardi.',
  timeout: 'GitHub non ha risposto in tempo: riprova più tardi.',
  network: 'Il server non riesce a raggiungere GitHub: riprova più tardi.',
  server: 'GitHub ha avuto un errore: riprova più tardi.',
  protocol: 'Risposta inattesa da GitHub.',
}

export interface WriteOptions {
  /** Voce da aggiungere in coda a log.md nello stesso commit. */
  logEntry?: string
  /** Oggetto del commit (facoltativo, una riga). */
  message?: string
}

export interface WrittenFile {
  path: string
  /** checksum della versione ora sul branch: è il prossimo `baseChecksum` */
  checksum: string
  action: 'create' | 'update' | 'unchanged'
  warnings?: string[]
}

export interface WriteSuccess {
  success: true
  /** SHA del commit, `null` se non c'era nulla da cambiare */
  commit: string | null
  files: WrittenFile[]
  /** presente se è stata aggiunta una voce a log.md */
  log?: { checksum: string }
}

export interface WriteConflictResult {
  success: false
  error: 'conflict'
  message: string
  /** checksum attuale sul branch (`null` = la pagina non esiste) */
  conflicts: { path: string; currentChecksum: string | null }[]
}

export interface WriteFailure {
  success: false
  error: string
}

export type WriteResult = WriteSuccess | WriteConflictResult | WriteFailure

/**
 * Chi esegue le scritture dei tool wikiWritePage / wikiWritePages / wikiAppendLog: in locale il
 * filesystem (`createLocalWriter`, stdio), da remoto un commit sul repo (`createRemoteWriter`).
 * Stessi input e stessi esiti, così i tool e le skill non distinguono il trasporto.
 */
export interface PageWriter {
  readonly mode: 'local' | 'remote'
  write(files: readonly PageWrite[], options?: WriteOptions): Promise<WriteResult>
  /** Solo una voce in coda a log.md: un'aggiunta non dipende dal contenuto precedente. */
  appendLog(entry: string): Promise<WriteResult>
  /** Limiti da descrivere al client (solo remoto). */
  readonly limits?: { maxContentChars: number; maxFiles: number; maxLogEntryChars: number }
}

export interface RemoteWriterOptions {
  svc: WikiService
  config: WritesConfig
  github: GitHubApi
  telemetry?: Telemetry
  /** Da dove leggere il principal; default `currentPrincipal` (letto a ogni chiamata). */
  principal?: () => Principal | undefined
  now?: () => number
}

/** Rifiuto previsto: motivo per l'audit (se c'è) e messaggio sicuro per il client. */
class Refusal extends Error {
  constructor(
    message: string,
    readonly reason?: DeniedReason,
  ) {
    super(message)
  }
}

/**
 * Percorso scrivibile da remoto: le stesse regole delle proposte (relativo, `.md`, niente
 * traversal né segmenti nascosti), ma i file di radice index.md, sources.md e overview.md sono
 * ammessi (servono all'INGEST). log.md no: si aggiorna solo in coda (`logEntry`, wikiAppendLog).
 */
export function writePathProblem(relPath: string): string | undefined {
  const problem = pathProblem(relPath)
  if (problem === 'riservato') return relPath === LOG_FILE ? 'log' : undefined
  return problem
}

const accessOf = (content: string): ParsedAccess => parseAccess(matter(content).data)

function conflictMessage(conflicts: WriteConflictResult['conflicts']): string {
  const missing = conflicts.filter((c) => c.currentChecksum === null).map((c) => c.path)
  const changed = conflicts.filter((c) => c.currentChecksum !== null).map((c) => c.path)
  return [
    changed.length > 0
      ? `Queste pagine esistono e sono diverse dalla versione indicata (o manca baseChecksum): ${changed.join(', ')}. Rileggile con wikiReadPage e riscrivile passando il loro checksum come baseChecksum.`
      : '',
    missing.length > 0
      ? `Queste pagine non esistono più (o non ancora): ${missing.join(', ')}. Per crearle ometti baseChecksum.`
      : '',
    'Nessun file è stato scritto.',
  ]
    .filter(Boolean)
    .join(' ')
}

export function createRemoteWriter(options: RemoteWriterOptions): PageWriter {
  const { svc, config, github } = options
  const tel = options.telemetry ?? processTelemetry()
  const logger: Logger = tel.logger
  const principalNow = options.principal ?? currentPrincipal
  const now = options.now ?? Date.now
  const wiki = svc.context.name
  const bot = { name: config.botName, email: config.botEmail }
  const repoPath = (relPath: string) => `${config.pathPrefix}${relPath}`
  // Limite per principal: ogni tentativo che supera il permesso `write` conta (anche i rifiuti),
  // come per le proposte.
  const limiter = new FailureRateLimiter({
    maxFailures: config.rateLimitMax,
    windowMs: config.rateLimitWindowSeconds * 1000,
    now,
  })

  const count = (outcome: WriteOutcome): void =>
    tel.metrics.inc(
      METRIC.writes,
      { wiki, outcome },
      'Scritture remote per wiki ed esito (committed|unchanged|conflict|denied|error)',
    )

  function deny(reason: DeniedReason, message: string): never {
    throw new Refusal(message, reason)
  }
  function invalid(message: string): never {
    throw new Refusal(message, 'invalid-content')
  }

  function authorizeCaller(): Principal {
    const principal = principalNow()
    if (!principal || !canWriteWiki(principal, wiki))
      deny('write-not-allowed', WRITE_DENIED_MESSAGE)
    const retry = limiter.retryAfterSeconds(principal.id)
    if (retry > 0) {
      deny(
        'rate-limited',
        `Troppe scritture in poco tempo: riprova tra circa ${Math.ceil(retry / 60)} minuti.`,
      )
    }
    limiter.recordFailure(principal.id)
    return principal
  }

  interface Prepared extends PageWrite {
    warnings: string[]
    incoming: ParsedAccess
  }

  function prepare(files: readonly PageWrite[], opts: WriteOptions): Prepared[] {
    if (files.length === 0 && opts.logEntry === undefined) invalid('Nessuna pagina da scrivere.')
    if (files.length > config.maxFiles)
      invalid(`Troppe pagine in una scrittura (massimo ${config.maxFiles}).`)
    if (opts.logEntry !== undefined) {
      if (opts.logEntry.trim() === '') invalid('La voce di log è vuota.')
      if (opts.logEntry.length > config.maxLogEntryChars)
        invalid(`La voce di log è troppo lunga (massimo ${config.maxLogEntryChars} caratteri).`)
    }
    const seen = new Set<string>()
    return files.map((f) => {
      const problem = writePathProblem(f.path)
      if (problem === 'log')
        invalid('log.md si aggiorna solo in coda: usa logEntry o wikiAppendLog.')
      if (problem !== undefined) deny('path-not-allowed', PATH_DENIED_MESSAGE)
      if (seen.has(f.path)) invalid(`Pagina ripetuta: ${f.path}`)
      seen.add(f.path)
      if (f.content.trim() === '') invalid(`Il contenuto di ${f.path} è vuoto.`)
      if (f.content.length > config.maxContentChars)
        invalid(`${f.path} è troppo grande (massimo ${config.maxContentChars} caratteri).`)
      if (f.baseChecksum !== undefined && !CHECKSUM_RE.test(f.baseChecksum))
        invalid(
          'baseChecksum deve essere di 12 caratteri esadecimali (il campo checksum di wikiReadPage).',
        )
      let warnings: string[]
      let incoming: ParsedAccess
      try {
        warnings = validateFrontmatter(f.path, f.content)
        incoming = accessOf(f.content)
      } catch (e) {
        // descrive il contenuto del client stesso: gli si mostra, ma breve
        invalid(oneLine(e instanceof Error ? e.message : 'Frontmatter non valido.', 400))
      }
      return {
        path: f.path,
        content: f.content,
        ...(f.baseChecksum === undefined ? {} : { baseChecksum: f.baseChecksum.toLowerCase() }),
        warnings,
        incoming,
      }
    })
  }

  async function run(
    principal: Principal,
    prepared: Prepared[],
    opts: WriteOptions,
  ): Promise<WriteSuccess | WriteConflictResult> {
    const isAdmin = principal.groups.includes(ADMIN_GROUP)

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // Un'istantanea coerente: tutti i file letti allo stesso commit del branch.
      const head = await github.getBranchSha(config.branch)
      const fetched = await Promise.all(prepared.map((f) => github.getFile(repoPath(f.path), head)))
      const fetchedLog: RemoteFileWithChecksum | null | undefined =
        opts.logEntry === undefined ? undefined : await github.getFile(repoPath(LOG_FILE), head)

      // 1. permessi sulla versione del repo. Una pagina che il principal non può leggere deve
      // comportarsi in ogni controllo come una pagina INESISTENTE: qui diventa `null` (l'audit
      // tiene il motivo con markDenied). Rifiutarla subito, o rispondere `conflict` col suo
      // checksum, la distinguerebbe da un percorso libero senza scrivere nulla. Il rifiuto arriva
      // solo al punto 4, dove una pagina davvero inesistente verrebbe creata.
      let hiddenReason: DeniedReason | undefined
      const readable = (remote: RemoteFileWithChecksum | null | undefined) => {
        if (!remote) return null
        const decision = authorize(accessOf(remote.content), principal, 'write')
        if (decision.allowed) return remote
        markDenied(decision.reason)
        hiddenReason ??= decision.reason
        return null
      }
      const remotes = fetched.map(readable)
      const hidden = fetched.map((r, i) => r !== null && remotes[i] === null)
      const remoteLog = readable(fetchedLog)
      const logHidden = fetchedLog !== undefined && fetchedLog !== null && remoteLog === null

      // 2. regole su visibilita/gruppi (come per le proposte)
      for (const [i, f] of prepared.entries()) {
        const remote = remotes[i]
        if (
          remote &&
          !isAdmin &&
          accessSignature(accessOf(remote.content)) !== accessSignature(f.incoming)
        ) {
          deny(
            'visibility',
            `Solo un admin può cambiare visibilita o gruppi di una pagina esistente (${f.path}): lasciali come sono.`,
          )
        }
        if (!canWrite(f.incoming, principal)) {
          deny(
            'visibility',
            `Una pagina riservata deve indicare tra i gruppi almeno uno dei tuoi, oppure serve un admin (${f.path}).`,
          )
        }
      }

      // 3. concorrenza: ogni file contro la versione del branch (le nascoste valgono inesistenti)
      const conflicts: WriteConflictResult['conflicts'] = []
      for (const [i, f] of prepared.entries()) {
        const remote = remotes[i]
        if (remote ? f.baseChecksum !== remote.checksum : f.baseChecksum !== undefined)
          conflicts.push({ path: f.path, currentChecksum: remote?.checksum ?? null })
      }
      if (conflicts.length > 0) {
        // Il checkout può essere indietro rispetto al branch (sync non ancora passato): chi
        // rilegge deve vedere la versione con cui confrontarsi, non quella vecchia. Mai le nascoste.
        await svc.rememberRemote(
          prepared.flatMap((f, i) => {
            const remote = remotes[i]
            return remote && conflicts.some((c) => c.path === f.path)
              ? [{ path: f.path, content: remote.content }]
              : []
          }),
        )
        return {
          success: false,
          error: 'conflict',
          message: conflictMessage(conflicts),
          conflicts,
        }
      }

      // Una «creazione» su una pagina che esiste ma è nascosta (o un log.md nascosto): qui una
      // pagina davvero inesistente verrebbe scritta, questa no. Stessa risposta di un percorso
      // vietato. Resta distinguibile solo al prezzo di un commit vero, registrato nell'audit.
      if (hidden.some(Boolean) || logHidden) deny(hiddenReason ?? 'visibility', PATH_DENIED_MESSAGE)

      // 4. cosa cambia davvero
      const changed = prepared.filter((f, i) => remotes[i]?.content !== f.content)
      const logContent =
        opts.logEntry === undefined ? undefined : `${remoteLog?.content ?? ''}\n${opts.logEntry}\n`
      const files: WrittenFile[] = prepared.map((f, i) => {
        const remote = remotes[i]
        return {
          path: f.path,
          checksum: sha12Of(f.content),
          action: !remote ? 'create' : remote.content === f.content ? 'unchanged' : 'update',
          ...(f.warnings.length > 0 ? { warnings: f.warnings } : {}),
        }
      })
      if (changed.length === 0 && logContent === undefined) {
        annotateAudit({ writeOutcome: 'unchanged' })
        return { success: true, commit: null, files }
      }

      // 5. un commit con tutti i file, aggiunto al branch senza forzare
      const entries = [
        ...changed.map((f) => ({ path: repoPath(f.path), content: f.content })),
        ...(logContent === undefined ? [] : [{ path: repoPath(LOG_FILE), content: logContent }]),
      ]
      const tree = await github.createTree(await github.getCommitTree(head), entries)
      const commit = await github.createCommit({
        message: writeCommitMessage({
          user: principal.user,
          principalId: principal.id,
          paths: changed.map((f) => f.path),
          log: logContent !== undefined,
          message: opts.message,
        }),
        tree,
        parents: [head],
        author: bot,
        committer: bot,
      })
      try {
        await github.updateBranch(config.branch, commit)
      } catch (e) {
        // il branch è avanzato: si rifà tutto sul nuovo stato (i controlli per file decidono)
        if (e instanceof GitHubError && e.kind === 'conflict' && attempt < MAX_ATTEMPTS) {
          logger.info('write-retry', {
            msg: 'branch avanzato durante la scrittura: nuovo tentativo',
            wiki,
            attempt,
          })
          continue
        }
        throw e
      }

      await svc.rememberRemote([
        ...changed.map((f) => ({ path: f.path, content: f.content })),
        ...(logContent === undefined ? [] : [{ path: LOG_FILE, content: logContent }]),
      ])
      annotateAudit({ writeOutcome: 'committed', commit, files: changed.length })
      return {
        success: true,
        commit,
        files,
        ...(logContent === undefined ? {} : { log: { checksum: sha12Of(logContent) } }),
      }
    }
    // tutti i tentativi persi contro altri commit
    throw new GitHubError('conflict', undefined, 'branch avanzato a ogni tentativo')
  }

  async function execute(files: readonly PageWrite[], opts: WriteOptions): Promise<WriteResult> {
    try {
      const principal = authorizeCaller()
      const prepared = prepare(files, opts)
      const result = await run(principal, prepared, opts)
      if (!result.success) {
        annotateAudit({ writeOutcome: 'conflict' })
        count('conflict')
      } else {
        count(result.commit === null ? 'unchanged' : 'committed')
      }
      return result
    } catch (e) {
      if (e instanceof Refusal) {
        if (e.reason) markDenied(e.reason)
        count('denied')
        return { success: false, error: e.message }
      }
      // Errore vero (GitHub o altro): il dettaglio resta nel log del server, al client una frase
      // fissa per tipo. Mai il token né il corpo della risposta di GitHub.
      count('error')
      logger.error('write-failed', {
        msg: 'scrittura remota non riuscita',
        wiki,
        kind: e instanceof GitHubError ? e.kind : 'internal',
        status: e instanceof GitHubError ? e.status : undefined,
        error: shortError(e),
      })
      return {
        success: false,
        error:
          e instanceof GitHubError ? GITHUB_MESSAGES[e.kind] : 'Errore imprevisto nella scrittura.',
      }
    }
  }

  return {
    mode: 'remote',
    limits: {
      maxContentChars: config.maxContentChars,
      maxFiles: config.maxFiles,
      maxLogEntryChars: config.maxLogEntryChars,
    },
    write: (files, opts = {}) => execute(files, opts),
    appendLog: (entry) => execute([], { logEntry: entry }),
  }
}

function sha12Of(content: string): string {
  return sha12(Buffer.from(content, 'utf-8'))
}

// --- scrittura locale (stdio) -----------------------------------------------------------------

/**
 * Scrittore locale: scrive nel checkout tramite il service (fiducia piena, nessun permesso da
 * controllare). `baseChecksum` è facoltativo: se presente deve combaciare con il file.
 */
export function createLocalWriter(svc: WikiService): PageWriter {
  // Solo wiki/ (fileChecksum ripiegherebbe su raw/ e un omonimo lì farebbe dire `update`).
  async function before(relPath: string): Promise<string | null> {
    try {
      return (await svc.getPage(relPath))?.checksum ?? null
    } catch {
      return null
    }
  }
  async function write(files: readonly PageWrite[], opts: WriteOptions = {}): Promise<WriteResult> {
    try {
      const previous = await Promise.all(files.map((f) => before(f.path)))
      const written = files.length === 0 ? [] : await svc.writePages(files, opts.logEntry)
      if (files.length === 0 && opts.logEntry !== undefined) await svc.appendLog(opts.logEntry)
      return {
        success: true,
        commit: null,
        files: written.map((w, i) => {
          const checksum = sha12Of(files[i].content)
          return {
            path: w.path,
            checksum,
            action:
              previous[i] === null ? 'create' : previous[i] === checksum ? 'unchanged' : 'update',
            ...(w.warnings.length > 0 ? { warnings: w.warnings } : {}),
          }
        }),
      }
    } catch (e) {
      if (e instanceof WriteConflict) {
        return {
          success: false,
          error: 'conflict',
          message: e.message,
          conflicts: [...e.conflicts],
        }
      }
      return { success: false, error: (e as Error).message }
    }
  }
  return {
    mode: 'local',
    write,
    appendLog: (entry) => write([], { logEntry: entry }),
  }
}

// --- avvio ------------------------------------------------------------------------------------

/**
 * Legge il token GitHub dalla variabile indicata da `tokenEnv` e costruisce lo scrittore. Lancia
 * `ConfigError` se manca: il server non deve partire con tool di scrittura che non funzionerebbero.
 */
export function createRemoteWriterFromConfig(
  svc: WikiService,
  env: NodeJS.ProcessEnv,
  telemetry: Telemetry,
): PageWriter {
  const config = svc.context.writes
  if (!config) throw new Error('la wiki non ha la configurazione writes')
  const token = env[config.tokenEnv]?.trim()
  if (!token) {
    throw new ConfigError(
      `Wiki "${svc.context.name}": «writes» è configurato ma la variabile d'ambiente ` +
        `${config.tokenEnv} (token GitHub) manca o è vuota.`,
    )
  }
  return createRemoteWriter({
    svc,
    config,
    telemetry,
    github: createGitHubClient({ apiUrl: config.apiUrl, token, repo: config.repo }),
  })
}
