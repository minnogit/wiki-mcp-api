import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, GITHUB_DEFAULTS, WRITE_DEFAULTS, parseWikiConfig } from '../src/config.js'
import { createAuthenticator, canWriteWiki, hashToken } from '../src/auth.js'
import { parseTokenFile } from '../src/token-file.js'
import { runCli } from '../src/cli/token.js'
import { createRemoteWriterFromConfig } from '../src/writes.js'
import { createWikiService } from '../src/wiki/service.js'
import { makeTelemetry } from './obs-helpers'

const BASE = path.resolve('/srv/wikis')
const parse = (entry: Record<string, unknown>) =>
  parseWikiConfig([{ name: 'hr', wikiPath: 'w', ...entry }], BASE)[0]

describe('configurazione github / writes', () => {
  it('writes = blocco github + limiti, con i valori predefiniti', () => {
    expect(parse({ github: { repo: 'acme/wiki' }, writes: {} }).writes).toEqual({
      repo: 'acme/wiki',
      ...GITHUB_DEFAULTS,
      ...WRITE_DEFAULTS,
    })
  })

  it('github dichiarato una volta serve proposte e scritture, con lo stesso branch', () => {
    const w = parse({ github: { repo: 'a/b', branch: 'dev' }, writes: {}, proposals: {} })
    expect(w.writes?.branch).toBe('dev')
    expect(w.proposals?.baseBranch).toBe('dev')
    expect(w.proposals?.repo).toBe('a/b')
  })

  it.each([
    [{ writes: {} }, /github/],
    [{ proposals: {} }, /github/],
    [{ github: { repo: 'a/b' }, writes: { maxFiles: 0 } }, /maxFiles/],
    [{ github: { repo: 'a/b' }, writes: { repo: 'a/b' } }, /repo|Unrecognized/],
    [{ github: { repo: 'a/b', labels: [] } }, /labels|Unrecognized/],
  ])('rifiuta %j', (entry, re) => {
    expect(() => parse(entry)).toThrow(ConfigError)
    expect(() => parse(entry)).toThrow(re)
  })

  it('github senza writes né proposals: nessun tool remoto di modifica', () => {
    const w = parse({ github: { repo: 'a/b' } })
    expect(w.writes).toBeUndefined()
    expect(w.proposals).toBeUndefined()
  })

  it('variabile del token mancante: ConfigError che nomina la variabile, mai un valore', () => {
    const ctx = parse({ github: { repo: 'a/b', tokenEnv: 'WIKI_GH' }, writes: {} })
    const svc = createWikiService(ctx)
    const { tel } = makeTelemetry()
    expect(() => createRemoteWriterFromConfig(svc, {}, tel)).toThrow(/WIKI_GH/)
    expect(() => createRemoteWriterFromConfig(svc, { WIKI_GH: '  ' }, tel)).toThrow(ConfigError)
    expect(createRemoteWriterFromConfig(svc, { WIKI_GH: 'fakegh_x' }, tel).mode).toBe('remote')
  })
})

describe('permesso write nel file dei token', () => {
  const entry = (extra: Record<string, unknown>) => ({
    id: 'a',
    user: 'a',
    wikis: ['hr'],
    tokenHash: hashToken('tok-a'),
    ...extra,
  })

  it('assente = nessuna scrittura; elenco o "*" la abilitano', () => {
    for (const [extra, can] of [
      [{}, false],
      [{ write: ['hr'] }, true],
      [{ write: '*' }, true],
    ] as const) {
      const entries = parseTokenFile([entry(extra)], ['hr'])
      const p = createAuthenticator({ entries: () => entries }).authenticate('tok-a')!
      expect(canWriteWiki(p, 'hr')).toBe(can)
    }
  })

  it('write deve stare dentro wikis e citare wiki esistenti', () => {
    expect(() => parseTokenFile([entry({ wikis: ['hr'], write: ['it'] })])).toThrow(/write/)
    expect(() => parseTokenFile([entry({ wikis: '*', write: ['fantasma'] })], ['hr'])).toThrow(
      /fantasma/,
    )
  })

  it('il CLI crea token con --write e lo mostra in list', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-write-cli-'))
    try {
      const file = path.join(dir, 'tokens.json')
      const io = { out: [] as string[], err: [] as string[] }
      const sink = { out: (t: string) => io.out.push(t), err: (t: string) => io.err.push(t) }
      expect(
        runCli(
          ['create', '--user', 'anna', '--wikis', 'hr', '--write', 'hr', '--file', file],
          {},
          sink,
        ),
      ).toBe(0)
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as { write?: unknown }[]
      expect(saved[0].write).toEqual(['hr'])
      io.out.length = 0
      expect(runCli(['list', '--file', file], {}, sink)).toBe(0)
      expect(io.out.join('\n')).toMatch(/SCRIVE/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('avvio di http.ts con writes', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('senza token GitHub non parte; con il token annuncia la scrittura, senza stamparlo', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-writecfg-'))
    dirs.push(dir)
    fs.mkdirSync(path.join(dir, 'wiki'))
    const cfgFile = path.join(dir, 'wikis.json')
    fs.writeFileSync(
      cfgFile,
      JSON.stringify([{ name: 'hr', wikiPath: 'wiki', github: { repo: 'acme/wiki' }, writes: {} }]),
    )
    const srv = net.createServer()
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as net.AddressInfo).port
    await new Promise((r) => srv.close(r))
    const launch = (extra: Record<string, string>) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
        cwd: path.resolve(__dirname, '..'),
        env: {
          PATH: process.env.PATH,
          WIKI_CONFIG: cfgFile,
          MCP_HTTP_TOKEN: 'tok-x',
          MCP_HTTP_PORT: String(port),
          ...extra,
        },
      })
      let out = ''
      child.stdout.on('data', (d: Buffer) => (out += d.toString()))
      return { child, out: () => out }
    }
    const a = launch({})
    expect(await new Promise<number | null>((r) => a.child.once('close', r))).toBe(1)
    expect(a.out()).toMatch(/GITHUB_TOKEN/)
    const b = launch({ GITHUB_TOKEN: 'fakegh_SEGRETO_DI_PROVA' })
    const end = Date.now() + 20_000
    while (!b.out().includes('scrittura attiva') && Date.now() < end)
      await new Promise((r) => setTimeout(r, 50))
    b.child.kill('SIGTERM')
    await new Promise((r) => b.child.once('close', r))
    expect(b.out()).toContain('scrittura attiva')
    expect(b.out()).not.toContain('fakegh_SEGRETO_DI_PROVA')
  }, 40_000)
})
