import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { auditTools } from '../src/audit.js'
import { LEGACY_PRINCIPAL, runWithPrincipal, type Principal } from '../src/auth.js'
import { parseWikiConfig, type WritesConfig } from '../src/config.js'
import { createGitHubClient } from '../src/github.js'
import { PATH_DENIED_MESSAGE } from '../src/proposals.js'
import { wikiAppendLogTool } from '../src/tools/append-log.js'
import { wikiWritePageTool } from '../src/tools/write-page.js'
import { wikiWritePagesTool } from '../src/tools/write-pages.js'
import { createLocalWriter, createRemoteWriter, writePathProblem } from '../src/writes.js'
import { createWikiService, sha12, type WikiService } from '../src/wiki/service.js'
import { FakeGitHub } from './fake-github.js'
import { cleanup, frontmatter, repoBlocks, setupService, writeTree, type Fixture } from './helpers'
import { makeTelemetry, type Ev } from './obs-helpers'

// Scrittura remota: commit sul repo tramite un finto GitHub locale, mai sul checkout servito.

const SECRET_BODY = 'CORPO-SCRITTO-CHE-NON-VA-NELL-AUDIT'
const page = (title: string, extra = '') =>
  frontmatter(extra ? { extra } : {}) + `# ${title}\n\n${SECRET_BODY}\n`

const APERTA = page('Aperta')
const HR = page('HR', 'visibilita: riservata\ngruppi: [hr]')

// Stato iniziale: il checkout servito e il branch del repo coincidono (sync appena passato).
const FILES: Record<string, string> = {
  'concetti/aperta.md': APERTA,
  'riservate/hr.md': HR,
  'index.md': '# Indice\n',
  'log.md': '# Log\n',
}

const who = (id: string, groups: string[] = [], extra: Partial<Principal> = {}): Principal => ({
  id,
  user: id.replace(/-\d+$/, ''),
  groups,
  wikis: '*',
  propose: [],
  write: ['test'],
  ...extra,
})
const ANNA = who('anna-1') // scrive, nessun gruppo
const HR_USER = who('hruser-1', ['hr'])
const ADMIN = who('admin-1', ['admin'])
const READER = who('lettore-1', [], { write: [] })

type Result = Record<string, unknown> & { success: boolean; error?: string }

interface Env {
  fx: Fixture
  fake: FakeGitHub
  svc: WikiService
  config: WritesConfig
  events: (name?: string) => Ev[]
  metrics: () => Promise<string>
  clock: { now: number }
  write: (p: Principal | undefined, input: Record<string, unknown>) => Promise<Result>
  writeMany: (p: Principal | undefined, input: Record<string, unknown>) => Promise<Result>
  appendLog: (p: Principal | undefined, entry: string) => Promise<Result>
  read: (
    p: Principal | undefined,
    slug: string,
  ) => Promise<{ content: string; checksum: string } | null>
}

let env: Env | undefined
afterEach(async () => {
  await env?.fake.stop()
  if (env) cleanup(env.fx)
  env = undefined
})

async function makeEnv(overrides: Record<string, unknown> = {}): Promise<Env> {
  const fake = new FakeGitHub()
  await fake.start()
  const fx = setupService(FILES)
  for (const [p, c] of Object.entries(FILES)) fake.seed(`wiki/${p}`, c)
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') }
  const svc = createWikiService({ name: 'test', wikiDir: fx.wikiDir }, { now: () => clock.now })
  const config = parseWikiConfig(
    [
      {
        name: 'test',
        wikiPath: 'wiki',
        ...repoBlocks({ repo: fake.repo, apiUrl: fake.url, ...overrides }, 'writes'),
      },
    ],
    fx.root,
  )[0].writes!
  const { tel, events } = makeTelemetry()
  const writer = createRemoteWriter({
    svc,
    config,
    telemetry: tel,
    github: createGitHubClient({ apiUrl: fake.url, token: fake.token, repo: fake.repo }),
    now: () => clock.now,
  })
  // I tool veri, avvolti da withAudit come in server.ts.
  const tools = auditTools(
    {
      wikiWritePage: wikiWritePageTool(writer),
      wikiWritePages: wikiWritePagesTool(writer),
      wikiAppendLog: wikiAppendLogTool(writer),
    },
    { wiki: 'test', auditor: tel.auditor, metrics: tel.metrics, queryMaxChars: 100 },
  )
  const exec =
    (name: keyof typeof tools) =>
    (p: Principal | undefined, input: unknown): Promise<Result> => {
      const run = () =>
        (tools[name].execute as (i: unknown, c: unknown) => Promise<Result>)(input, {})
      return p ? runWithPrincipal(p, run) : run()
    }
  return {
    fx,
    fake,
    svc,
    config,
    events,
    metrics: () => tel.metrics.renderText(),
    clock,
    write: exec('wikiWritePage'),
    writeMany: exec('wikiWritePages'),
    appendLog: (p, entry) => exec('wikiAppendLog')(p, { entry }),
    read: async (p, slug) => {
      const r = () => svc.getPage(slug)
      return p ? runWithPrincipal(p, r) : r()
    },
  }
}

const onDisk = (e: Env, rel: string) => fs.readFileSync(path.join(e.fx.wikiDir, rel), 'utf-8')

describe('scrittura remota: commit sul repo', () => {
  it('pagina nuova senza baseChecksum: un commit del bot sul branch, il checkout non si tocca', async () => {
    env = await makeEnv()
    const content = page('Nuova')
    const r = await env.write(ANNA, { path: 'concetti/nuova.md', content })
    expect(r).toMatchObject({
      success: true,
      files: [{ path: 'concetti/nuova.md', action: 'create', checksum: sha12(content) }],
    })
    expect(typeof r.commit).toBe('string')
    expect(env.fake.file('wiki/concetti/nuova.md')).toBe(content)
    expect(env.fake.gitCommits).toHaveLength(1)
    const commit = env.fake.gitCommits[0]
    expect(commit.paths).toEqual(['wiki/concetti/nuova.md'])
    expect(commit.author.name).toBe('wiki-mcp-bot')
    expect(commit.message).toMatch(/^wiki: concetti\/nuova\.md\n/)
    expect(commit.message).toMatch(/\n\nWritten-by: anna \(anna-1\)$/)
    // il checkout servito resta com'era (lo aggiornerà il sync)
    expect(fs.existsSync(path.join(env.fx.wikiDir, 'concetti/nuova.md'))).toBe(false)
  })

  it('chi ha scritto rilegge subito la sua versione (sovrapposizione), anche in ricerca', async () => {
    env = await makeEnv()
    const content = page('Nuova pagina sovrapposta')
    await env.write(ANNA, { path: 'concetti/nuova.md', content })
    const read = await env.read(ANNA, 'concetti/nuova')
    expect(read?.checksum).toBe(sha12(content))
    expect(read?.content).toContain(SECRET_BODY)
    const found = await runWithPrincipal(ANNA, () => env!.svc.searchPages({ q: 'sovrapposta' }))
    expect(found.map((p) => p.slug)).toContain('concetti/nuova')
    // il checksum non entra nei risultati di ricerca
    expect(found[0]).not.toHaveProperty('checksum')
  })

  it('modifica con il baseChecksum letto: update; il prossimo baseChecksum è quello restituito', async () => {
    env = await makeEnv()
    const before = await env.read(ANNA, 'concetti/aperta')
    expect(before?.checksum).toBe(sha12(APERTA))
    const v2 = page('Aperta v2')
    const r = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: v2,
      baseChecksum: before!.checksum,
    })
    expect(r).toMatchObject({ success: true, files: [{ action: 'update', checksum: sha12(v2) }] })
    const v3 = page('Aperta v3')
    const r3 = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: v3,
      baseChecksum: sha12(v2),
    })
    expect(r3.success).toBe(true)
    expect(env.fake.file('wiki/concetti/aperta.md')).toBe(v3)
    expect(env.fake.gitCommits).toHaveLength(2)
  })

  it('pagina esistente senza baseChecksum: conflict con il checksum attuale, niente commit', async () => {
    env = await makeEnv()
    const r = await env.write(ANNA, { path: 'concetti/aperta.md', content: page('X') })
    expect(r).toMatchObject({
      success: false,
      error: 'conflict',
      conflicts: [{ path: 'concetti/aperta.md', currentChecksum: sha12(APERTA) }],
    })
    expect(String(r.message)).toMatch(/wikiReadPage/)
    expect(String(r.message)).toMatch(/baseChecksum/)
    expect(env.fake.gitCommits).toHaveLength(0)
  })

  it('branch più avanti del checkout: conflict, e la rilettura mostra già la versione del repo', async () => {
    env = await makeEnv()
    const pushed = page('Aperta modificata da un push locale')
    env.fake.seed('wiki/concetti/aperta.md', pushed) // il sync non è ancora passato
    const stale = await env.read(ANNA, 'concetti/aperta')
    expect(stale?.checksum).toBe(sha12(APERTA))
    const r = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: page('mia'),
      baseChecksum: stale!.checksum,
    })
    expect(r).toMatchObject({
      error: 'conflict',
      conflicts: [{ currentChecksum: sha12(pushed) }],
    })
    const fresh = await env.read(ANNA, 'concetti/aperta')
    expect(fresh?.checksum).toBe(sha12(pushed))
    // con il checksum nuovo la scrittura passa
    const ok = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: page('mia'),
      baseChecksum: fresh!.checksum,
    })
    expect(ok.success).toBe(true)
  })

  it('baseChecksum su una pagina che non esiste: conflict con currentChecksum null', async () => {
    env = await makeEnv()
    const r = await env.write(ANNA, {
      path: 'concetti/mai-esistita.md',
      content: page('X'),
      baseChecksum: 'abcdef012345',
    })
    expect(r).toMatchObject({
      error: 'conflict',
      conflicts: [{ path: 'concetti/mai-esistita.md', currentChecksum: null }],
    })
  })

  it('contenuto identico: nessun commit, action unchanged', async () => {
    env = await makeEnv()
    const r = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: APERTA,
      baseChecksum: sha12(APERTA),
    })
    expect(r).toMatchObject({ success: true, commit: null, files: [{ action: 'unchanged' }] })
    expect(env.fake.gitCommits).toHaveLength(0)
  })
})

describe('più pagine in un commit (wikiWritePages)', () => {
  it('pagine, index.md e voce di log in un solo commit', async () => {
    env = await makeEnv()
    const r = await env.writeMany(ANNA, {
      pages: [
        { path: 'concetti/a.md', content: page('A') },
        { path: 'concetti/b.md', content: page('B') },
        {
          path: 'concetti/aperta.md',
          content: page('Aperta aggiornata'),
          baseChecksum: sha12(APERTA),
        },
        {
          path: 'index.md',
          content: '# Indice\n\n- [[a]]\n- [[b]]\n',
          baseChecksum: sha12('# Indice\n'),
        },
      ],
      logEntry: '## [2026-12-08] ingest | due pagine',
      message: 'ingest: due pagine\nCo-authored-by: intruso',
    })
    expect(r.success).toBe(true)
    expect(env.fake.gitCommits).toHaveLength(1)
    const commit = env.fake.gitCommits[0]
    expect([...commit.paths].sort()).toEqual(
      [
        'wiki/concetti/a.md',
        'wiki/concetti/aperta.md',
        'wiki/concetti/b.md',
        'wiki/index.md',
        'wiki/log.md',
      ].sort(),
    )
    // l'oggetto del client resta su una riga: nessun trailer iniettato
    expect(commit.message.split('\n')[0]).toBe('ingest: due pagine Co-authored-by: intruso')
    expect(commit.message).not.toMatch(/^Co-authored-by/m)
    expect(env.fake.file('wiki/log.md')).toBe('# Log\n\n## [2026-12-08] ingest | due pagine\n')
    expect((r.log as { checksum: string }).checksum).toBe(sha12(env.fake.file('wiki/log.md')!))
    // tutte visibili subito
    for (const slug of ['concetti/a', 'concetti/b', 'index', 'log'])
      expect(await env.read(ANNA, slug)).not.toBeNull()
  })

  it('un conflitto su una pagina blocca tutto: nessun file scritto', async () => {
    env = await makeEnv()
    const r = await env.writeMany(ANNA, {
      pages: [
        { path: 'concetti/a.md', content: page('A') },
        { path: 'concetti/aperta.md', content: page('senza base') },
      ],
      logEntry: '## [2026-12-08] ingest | x',
    })
    expect(r).toMatchObject({ error: 'conflict', conflicts: [{ path: 'concetti/aperta.md' }] })
    expect(env.fake.gitCommits).toHaveLength(0)
    expect(env.fake.file('wiki/concetti/a.md')).toBeUndefined()
  })

  it('log.md non si scrive come pagina; percorsi, ripetizioni e limiti', async () => {
    env = await makeEnv({ maxFiles: 2, maxContentChars: 400 })
    const log = await env.writeMany(ANNA, { pages: [{ path: 'log.md', content: '# Log\n' }] })
    expect(log.error).toMatch(/log\.md si aggiorna solo in coda/)
    const traversal = await env.write(ANNA, { path: '../fuori.md', content: page('X') })
    expect(traversal).toEqual({ success: false, error: PATH_DENIED_MESSAGE })
    const dup = await env.writeMany(ANNA, {
      pages: [
        { path: 'concetti/a.md', content: page('A') },
        { path: 'concetti/a.md', content: page('A') },
      ],
    })
    expect(dup.error).toMatch(/ripetuta/)
    const many = await env.writeMany(ANNA, {
      pages: ['a', 'b', 'c'].map((n) => ({ path: `concetti/${n}.md`, content: page(n) })),
    })
    expect(many.error).toMatch(/massimo 2/)
    const big = await env.write(ANNA, { path: 'concetti/big.md', content: page('x'.repeat(500)) })
    expect(big.error).toMatch(/troppo grande/)
    const bad = await env.write(ANNA, { path: 'concetti/bad.md', content: '---\ntipo: boh\n---\n' })
    expect(bad.error).toMatch(/Frontmatter non valido/)
    const badBase = await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: page('x'),
      baseChecksum: 'zz',
    })
    expect(badBase.error).toMatch(/12 caratteri/)
    expect(env.fake.gitCommits).toHaveLength(0)
  })

  it('wikiAppendLog da remoto: un commit che aggiunge la voce in coda', async () => {
    env = await makeEnv()
    const r = await env.appendLog(ANNA, '## [2026-12-08] query | domanda')
    expect(r.success).toBe(true)
    expect(env.fake.file('wiki/log.md')).toBe('# Log\n\n## [2026-12-08] query | domanda\n')
    expect(env.fake.gitCommits[0].message.split('\n')[0]).toBe('wiki: voce di log')
  })

  it('writePathProblem: radice ammessa tranne log.md', () => {
    expect(writePathProblem('index.md')).toBeUndefined()
    expect(writePathProblem('sources.md')).toBeUndefined()
    expect(writePathProblem('overview.md')).toBeUndefined()
    expect(writePathProblem('log.md')).toBe('log')
    expect(writePathProblem('concetti/.nascosta.md')).toBeDefined()
    expect(writePathProblem('concetti/x.txt')).toBeDefined()
  })
})

describe('file oltre 1 MB', () => {
  it('log.md grande (contents senza contenuto): letto dal blob, la voce si accoda senza troncare', async () => {
    env = await makeEnv()
    const big = '# Log\n' + 'riga di log\n'.repeat(200)
    env.fake.seed('wiki/log.md', big)
    env.fake.largeFiles.add('wiki/log.md')
    const r = await env.appendLog(ANNA, '## [2026-12-08] query | grande')
    expect(r.success).toBe(true)
    expect(env.fake.file('wiki/log.md')).toBe(`${big}\n## [2026-12-08] query | grande\n`)
    expect(env.fake.requests.some((q) => q.path.includes('/git/blobs/'))).toBe(true)
  })
})

describe('concorrenza sul branch', () => {
  it('commit concorrente su un altro file fra lettura e scrittura: si riprova e passa', async () => {
    env = await makeEnv()
    const e = env
    e.fake.beforeRefUpdate = () => e.fake.seed('wiki/concetti/altro.md', page('Altro'))
    const r = await e.write(ANNA, { path: 'concetti/nuova.md', content: page('Nuova') })
    expect(r.success).toBe(true)
    expect(e.fake.file('wiki/concetti/nuova.md')).toBeDefined()
    expect(e.fake.file('wiki/concetti/altro.md')).toBeDefined()
    // il primo commit è stato scartato, il secondo è sopra il commit concorrente
    expect(e.fake.gitCommits).toHaveLength(2)
    expect(e.events('write-retry')).toHaveLength(1)
  })

  it('commit concorrente sullo stesso file: al nuovo tentativo è un conflict', async () => {
    env = await makeEnv()
    const e = env
    const theirs = page('Loro')
    e.fake.beforeRefUpdate = () => e.fake.seed('wiki/concetti/aperta.md', theirs)
    const r = await e.write(ANNA, {
      path: 'concetti/aperta.md',
      content: page('Mia'),
      baseChecksum: sha12(APERTA),
    })
    expect(r).toMatchObject({ error: 'conflict', conflicts: [{ currentChecksum: sha12(theirs) }] })
    expect(e.fake.file('wiki/concetti/aperta.md')).toBe(theirs)
  })

  it('branch protetto: messaggio dedicato, niente dettagli di GitHub', async () => {
    env = await makeEnv()
    env.fake.failNext(
      'PATCH',
      /\/git\/refs\/heads\//,
      422,
      'Protected branch update failed for refs/heads/main.',
    )
    const r = await env.write(ANNA, { path: 'concetti/nuova.md', content: page('Nuova') })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/protetto/)
    expect(JSON.stringify(r)).not.toMatch(/refs\/heads|Protected branch/)
    expect(env.fake.file('wiki/concetti/nuova.md')).toBeUndefined()
  })
})

describe('permessi', () => {
  it('senza permesso write (o legacy, o senza accesso alla wiki): rifiuto, nessuna chiamata a GitHub', async () => {
    env = await makeEnv()
    const before = env.fake.requests.length
    for (const p of [READER, LEGACY_PRINCIPAL, who('altro-1', [], { wikis: ['altra'] })]) {
      const r = await env.write(p, { path: 'concetti/nuova.md', content: page('X') })
      expect(r).toEqual({
        success: false,
        error: 'Non hai il permesso di scrivere su questa wiki.',
      })
    }
    expect(env.fake.requests.length).toBe(before)
    const reasons = env.events('audit').map((e) => [e.principal.id, e.outcome, e.reason])
    expect(reasons).toEqual([
      ['lettore-1', 'denied', 'write-not-allowed'],
      ['legacy', 'denied', 'write-not-allowed'],
      ['altro-1', 'denied', 'write-not-allowed'],
    ])
  })

  it('pagina nascosta = pagina inesistente in ogni controllo che non scrive nulla', async () => {
    env = await makeEnv()
    // il percorso «libero» con cui confrontarsi: stesso nome nella stessa cartella
    const free = 'riservate/libera.md'
    const hidden = 'riservate/hr.md'
    const same = (r: Result) => JSON.parse(JSON.stringify(r).replaceAll(hidden, free)) as Result
    for (const baseChecksum of [sha12(HR), 'abcdef012345']) {
      const h = await env.write(ANNA, { path: hidden, content: page('X'), baseChecksum })
      const f = await env.write(ANNA, { path: free, content: page('X'), baseChecksum })
      expect(f).toMatchObject({ error: 'conflict', conflicts: [{ currentChecksum: null }] })
      expect(same(h)).toEqual(f)
    }
    // sonda a più file: una pagina leggibile con checksum sbagliato forza il conflitto, la sonda
    // va senza checksum. Nascosta o inesistente, la risposta è la stessa e nulla viene scritto.
    const probe = async (p: string) =>
      env!.writeMany(ANNA, {
        pages: [
          { path: 'concetti/aperta.md', content: page('X'), baseChecksum: 'abcdef012345' },
          { path: p, content: page('Y') },
        ],
      })
    expect(same(await probe(hidden))).toEqual(await probe(free))
    expect(env.fake.gitCommits).toHaveLength(0)
    // l'audit sa la differenza
    const reasons = env.events('audit').map((e) => [e.outcome, e.reason ?? e.writeOutcome])
    expect(reasons).toContainEqual(['denied', 'visibility'])
    // sovrapposizione: il contenuto della nascosta non entra mai
    expect(await env.read(HR_USER, 'riservate/hr')).not.toBeNull()
    expect(await env.read(ANNA, 'riservate/hr')).toBeNull()
  })

  it('creare sopra una pagina nascosta: rifiutato come un percorso vietato, solo al momento del commit', async () => {
    env = await makeEnv()
    const r = await env.write(ANNA, { path: 'riservate/hr.md', content: page('X') })
    const invalid = await env.write(ANNA, { path: '../x.md', content: page('X') })
    expect(r).toEqual({ success: false, error: PATH_DENIED_MESSAGE })
    expect(invalid).toEqual(r)
    expect(env.fake.gitCommits).toHaveLength(0)
    expect(env.fake.file('wiki/riservate/hr.md')).toBe(HR)
    expect(env.events('audit').map((e) => e.reason)).toEqual(['visibility', 'path-not-allowed'])
  })

  it('log.md nascosto: la voce non si aggiunge', async () => {
    env = await makeEnv()
    env.fake.seed('wiki/log.md', '---\nvisibilita: riservata\ngruppi: [hr]\n---\n# Log\n')
    const r = await env.appendLog(ANNA, '## [2026-12-08] query | x')
    expect(r).toEqual({ success: false, error: PATH_DENIED_MESSAGE })
    expect((await env.appendLog(HR_USER, '## [2026-12-08] query | x')).success).toBe(true)
  })

  it('chi è nel gruppo scrive la riservata; senza admin non cambia visibilita/gruppi', async () => {
    env = await makeEnv()
    const ok = await env.write(HR_USER, {
      path: 'riservate/hr.md',
      content: page('HR v2', 'visibilita: riservata\ngruppi: [hr]'),
      baseChecksum: sha12(HR),
    })
    expect(ok.success).toBe(true)
    const open = await env.write(HR_USER, {
      path: 'riservate/hr.md',
      content: page('HR aperta'),
      baseChecksum: sha12(page('HR v2', 'visibilita: riservata\ngruppi: [hr]')),
    })
    expect(open.error).toMatch(/Solo un admin/)
    const admin = await env.write(ADMIN, {
      path: 'riservate/hr.md',
      content: page('HR aperta'),
      baseChecksum: sha12(page('HR v2', 'visibilita: riservata\ngruppi: [hr]')),
    })
    expect(admin.success).toBe(true)
  })

  it('pagina nuova riservata: serve un proprio gruppo tra i gruppi indicati', async () => {
    env = await makeEnv()
    const notMine = await env.write(ANNA, {
      path: 'riservate/legale.md',
      content: page('L', 'visibilita: riservata\ngruppi: [legal]'),
    })
    expect(notMine.error).toMatch(/almeno uno dei tuoi/)
    const mine = await env.write(HR_USER, {
      path: 'riservate/nuova-hr.md',
      content: page('N', 'visibilita: riservata\ngruppi: [hr]'),
    })
    expect(mine.success).toBe(true)
    // la sovrapposizione rispetta la visibilità: ANNA non la vede, HR sì
    expect(await env.read(ANNA, 'riservate/nuova-hr')).toBeNull()
    expect(await env.read(HR_USER, 'riservate/nuova-hr')).not.toBeNull()
    const list = await runWithPrincipal(ANNA, () => env!.svc.getAllPages())
    expect(list.map((p) => p.slug)).not.toContain('riservate/nuova-hr')
  })

  it('rate limit per principal, rifiuti compresi', async () => {
    env = await makeEnv({ rateLimitMax: 2 })
    await env.write(ANNA, { path: '../a.md', content: page('A') })
    await env.write(ANNA, { path: 'concetti/a.md', content: page('A') })
    const third = await env.write(ANNA, { path: 'concetti/b.md', content: page('B') })
    expect(third.error).toMatch(/Troppe scritture/)
    expect((await env.write(HR_USER, { path: 'concetti/c.md', content: page('C') })).success).toBe(
      true,
    )
  })
})

describe('sovrapposizione: quando il checkout raggiunge il commit', () => {
  it('dopo il sync la pagina si legge dal checkout; senza sync scade e lo segnala', async () => {
    env = await makeEnv()
    const content = page('Nuova')
    await env.write(ANNA, { path: 'concetti/nuova.md', content })
    expect((await env.read(ANNA, 'concetti/nuova'))?.content).toContain(SECRET_BODY)
    // il sync porta il commit e poi qualcuno modifica ancora la pagina: vince il checkout
    const later = page('Più recente')
    writeTree(env.fx.wikiDir, { 'concetti/nuova.md': later })
    expect((await env.read(ANNA, 'concetti/nuova'))?.checksum).toBe(sha12(later))

    // una seconda scrittura senza sync: dopo 10 minuti la voce scade
    await env.write(ANNA, {
      path: 'concetti/aperta.md',
      content: page('in attesa di sync'),
      baseChecksum: sha12(APERTA),
    })
    expect((await env.read(ANNA, 'concetti/aperta'))?.checksum).toBe(
      sha12(page('in attesa di sync')),
    )
    env.clock.now += 11 * 60 * 1000
    expect((await env.read(ANNA, 'concetti/aperta'))?.checksum).toBe(
      sha12(onDisk(env, 'concetti/aperta.md')),
    )
  })
})

describe('audit e metriche', () => {
  it('l audit ha percorsi, lunghezze ed esito, mai il contenuto; la metrica conta gli esiti', async () => {
    env = await makeEnv()
    await env.write(ANNA, { path: 'concetti/nuova.md', content: page('N') })
    await env.write(ANNA, { path: 'concetti/aperta.md', content: page('senza base') })
    await env.writeMany(ANNA, {
      pages: [{ path: 'concetti/m.md', content: page('M') }],
      logEntry: '## [2026-12-08] ingest | m',
    })
    const audit = env.events('audit')
    expect(audit.map((e) => [e.tool, e.outcome, e.writeOutcome])).toEqual([
      ['wikiWritePage', 'ok', 'committed'],
      ['wikiWritePage', 'error', 'conflict'],
      ['wikiWritePages', 'ok', 'committed'],
    ])
    expect(audit[0].args).toEqual({ path: 'concetti/nuova.md', contentLength: page('N').length })
    expect(typeof audit[0].commit).toBe('string')
    expect(audit[2].args).toMatchObject({ pageCount: 1, paths: ['concetti/m.md'] })
    expect(JSON.stringify(audit)).not.toContain(SECRET_BODY)
    const metrics = await env.metrics()
    expect(metrics).toMatch(/wiki_mcp_writes_total\{wiki="test",outcome="committed"\} 2/)
    expect(metrics).toMatch(/wiki_mcp_writes_total\{wiki="test",outcome="conflict"\} 1/)
  })
})

describe('scrittura locale (stdio)', () => {
  let fx: Fixture | undefined
  afterEach(() => {
    if (fx) cleanup(fx)
    fx = undefined
  })

  it('action locale: un omonimo in raw/ non trasforma una creazione in update', async () => {
    fx = setupService(FILES, { 'concetti/nuova.md': 'sorgente con lo stesso nome' })
    const r = await createLocalWriter(fx.svc).write([
      { path: 'concetti/nuova.md', content: page('N') },
    ])
    expect(r).toMatchObject({ success: true, files: [{ action: 'create' }] })
  })

  it('baseChecksum facoltativo: se presente e il file è cambiato, conflict; senza, sovrascrive', async () => {
    fx = setupService(FILES)
    const writer = createLocalWriter(fx.svc)
    const stale = await writer.write([
      { path: 'concetti/aperta.md', content: page('X'), baseChecksum: 'abcdef012345' },
    ])
    expect(stale).toMatchObject({
      success: false,
      error: 'conflict',
      conflicts: [{ path: 'concetti/aperta.md', currentChecksum: sha12(APERTA) }],
    })
    expect(onDiskOf(fx, 'concetti/aperta.md')).toBe(APERTA)
    const ok = await writer.write([{ path: 'concetti/aperta.md', content: page('Y') }])
    expect(ok).toMatchObject({ success: true, files: [{ action: 'update' }] })
  })

  it('più pagine: un frontmatter sbagliato blocca tutto prima di scrivere', async () => {
    fx = setupService(FILES)
    const writer = createLocalWriter(fx.svc)
    const r = await writer.write(
      [
        { path: 'concetti/a.md', content: page('A') },
        { path: 'concetti/b.md', content: '---\ntipo: boh\n---\n' },
      ],
      { logEntry: '## [2026-12-08] ingest | x' },
    )
    expect(r.success).toBe(false)
    expect(fs.existsSync(path.join(fx.wikiDir, 'concetti/a.md'))).toBe(false)
    expect(onDiskOf(fx, 'log.md')).toBe('# Log\n')
    const ok = await writer.write([{ path: 'concetti/a.md', content: page('A') }], {
      logEntry: '## [2026-12-08] ingest | a',
    })
    expect(ok.success).toBe(true)
    expect(onDiskOf(fx, 'log.md')).toContain('## [2026-12-08] ingest | a')
  })
})

const onDiskOf = (fx: Fixture, rel: string) => fs.readFileSync(path.join(fx.wikiDir, rel), 'utf-8')
