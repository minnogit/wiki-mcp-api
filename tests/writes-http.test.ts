import * as fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAuthFromEnv, hashToken, runWithPrincipal } from '../src/auth.js'
import { parseWikiConfig } from '../src/config.js'
import { createGitHubClient } from '../src/github.js'
import { FailureRateLimiter, createRequestHandler } from '../src/http-auth.js'
import { buildRemoteServer } from '../src/server.js'
import { writeTokenFile } from '../src/token-file.js'
import { createLocalWriter, createRemoteWriter } from '../src/writes.js'
import { sha12 } from '../src/wiki/service.js'
import { FakeGitHub } from './fake-github.js'
import {
  cleanup,
  frontmatter,
  makeService,
  repoBlocks,
  setupService,
  type Fixture,
} from './helpers'
import { callTool, makeTelemetry, openSession, rpc } from './obs-helpers'

// End to end: HTTP vero, MCPServer vero, token per utente (uno con `write`, uno senza, il legacy)
// e un finto GitHub locale. Nessuna chiamata alla vera API di GitHub; il checkout non si scrive.

const T_ANNA = 'tok-anna-scrive-0123456789'
const T_BRUNO = 'tok-bruno-legge-98765'
const T_LEGACY = 'tok-legacy-0000000000'

const APERTO = frontmatter() + '# Aperto\n\nTesto.\n'
const FILES: Record<string, string> = { 'concetti/aperto.md': APERTO, 'log.md': '# Log\n' }

let server: http.Server | undefined
let fixture: Fixture | undefined
let fake: FakeGitHub | undefined
let tmp: string | undefined
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
  await fake?.stop()
  if (fixture) cleanup(fixture)
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

async function start() {
  fake = new FakeGitHub()
  await fake.start()
  for (const [p, c] of Object.entries(FILES)) fake.seed(`wiki/${p}`, c)
  fixture = setupService(FILES)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-write-http-'))
  const file = path.join(tmp, 'tokens.json')
  writeTokenFile(file, [
    {
      id: 'anna-1',
      user: 'anna',
      wikis: ['hr'],
      write: ['hr'],
      tokenHash: hashToken(T_ANNA),
    },
    { id: 'bruno-1', user: 'bruno', wikis: ['hr'], tokenHash: hashToken(T_BRUNO) },
  ])
  const { authenticator } = createAuthFromEnv(
    { MCP_HTTP_TOKENS_FILE: file, MCP_HTTP_TOKEN: T_LEGACY },
    ['hr'],
  )
  const t = makeTelemetry()
  const svc = makeService(fixture.wikiDir, undefined, { name: 'hr' })
  const writes = parseWikiConfig(
    [{ name: 'hr', wikiPath: 'x', ...repoBlocks({ repo: fake.repo, apiUrl: fake.url }, 'writes') }],
    fixture.root,
  )[0].writes!
  const writer = createRemoteWriter({
    svc,
    config: writes,
    telemetry: t.tel,
    github: createGitHubClient({ apiUrl: fake.url, token: fake.token, repo: fake.repo }),
  })
  const mcp = buildRemoteServer(svc, { exposeRaw: false, telemetry: t.tel, writer })
  const handler = createRequestHandler({
    auth: authenticator,
    limiter: new FailureRateLimiter({ maxFailures: 100, windowMs: 60_000 }),
    telemetry: t.tel,
    wikis: ['hr'],
    mcp: (_wiki, url, req, res, principal) =>
      runWithPrincipal(principal, () => mcp.startHTTP({ url, httpPath: url.pathname, req, res })),
  })
  server = http.createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/hr`
  return { url, fake, mcp, ...t }
}

function parseBody(raw: string): {
  result?: { content?: { text: string }[]; tools?: { name: string }[] }
} {
  const body = raw.startsWith('{')
    ? raw
    : (raw.split('\n').find((l) => l.startsWith('data: ')) ?? 'data: {}').slice(6)
  return JSON.parse(body) as never
}
const toolResult = (raw: string): unknown => {
  const text = parseBody(raw).result?.content?.[0]?.text
  return text === undefined ? null : JSON.parse(text)
}

async function as(url: string, token: string) {
  const session = await openSession(url, token)
  return async (name: string, args: unknown = {}) =>
    toolResult(await callTool(url, token, session, name, args))
}

describe('scrittura remota su HTTP con token diversi', () => {
  it('i tool sono elencati per tutti; chi ha write fa commit e rilegge subito, gli altri sono rifiutati', async () => {
    const { url, fake, mcp, events } = await start()

    expect(mcp.instructions).toContain('commit sul repository della wiki')
    const session = await openSession(url, T_BRUNO)
    const list = parseBody(
      await (
        await rpc(url, T_BRUNO, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, session)
      ).text(),
    )
    const names = list.result?.tools?.map((t) => t.name) ?? []
    for (const n of ['wikiWritePage', 'wikiWritePages', 'wikiAppendLog']) expect(names).toContain(n)

    const anna = await as(url, T_ANNA)
    const read = (await anna('wikiReadPage', { slug: 'concetti/aperto' })) as { checksum: string }
    expect(read.checksum).toBe(sha12(APERTO))
    const v2 = frontmatter() + '# Aperto\n\nTesto aggiornato da remoto.\n'
    const ok = (await anna('wikiWritePages', {
      pages: [{ path: 'concetti/aperto.md', content: v2, baseChecksum: read.checksum }],
      logEntry: '## [2026-12-08] refactor | aperto',
    })) as { success: boolean; commit: string }
    expect(ok.success).toBe(true)
    expect(fake.file('wiki/concetti/aperto.md')).toBe(v2)
    expect(fake.gitCommits[0].message).toMatch(/Written-by: anna \(anna-1\)$/)
    // il checkout non è stato scritto, ma la lettura vede già la nuova versione
    expect(fs.readFileSync(path.join(fixture!.wikiDir, 'concetti/aperto.md'), 'utf-8')).toBe(APERTO)
    const after = (await anna('wikiReadPage', { slug: 'concetti/aperto' })) as {
      checksum: string
      content: string
    }
    expect(after.checksum).toBe(sha12(v2))
    expect(after.content).toContain('aggiornato da remoto')

    const before = fake.requests.length
    for (const token of [T_BRUNO, T_LEGACY]) {
      const r = (await (
        await as(url, token)
      )('wikiWritePage', { path: 'concetti/altro.md', content: v2 })) as {
        success: boolean
        error: string
      }
      expect(r).toEqual({
        success: false,
        error: 'Non hai il permesso di scrivere su questa wiki.',
      })
    }
    expect(fake.requests.length).toBe(before)

    const audit = events('audit').filter((e) => e.tool.startsWith('wikiWrite'))
    expect(audit.map((e) => [e.principal.id, e.outcome, e.reason ?? e.writeOutcome])).toEqual([
      ['anna-1', 'ok', 'committed'],
      ['bruno-1', 'denied', 'write-not-allowed'],
      ['legacy', 'denied', 'write-not-allowed'],
    ])
  })
})

describe('buildRemoteServer', () => {
  it('rifiuta uno scrittore locale: da remoto non si scrive mai sul checkout', () => {
    fixture = setupService(FILES)
    expect(() =>
      buildRemoteServer(fixture!.svc, { writer: createLocalWriter(fixture!.svc) }),
    ).toThrow(/scrittore remoto/)
  })
})
