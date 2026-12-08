import * as fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { SignJWT, exportJWK, exportSPKI, generateKeyPair, type JWK, type CryptoKey } from 'jose'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  LEGACY_PRINCIPAL,
  canPropose,
  canWriteWiki,
  createAuthFromEnv,
  runWithPrincipal,
} from '../src/auth.js'
import { ConfigError, parseWikiConfig, type WikiAccess } from '../src/config.js'
import { FailureRateLimiter, createRequestHandler } from '../src/http-auth.js'
import { claimAt, looksLikeJwt } from '../src/jwt.js'
import { AUTH_REASONS } from '../src/metrics.js'
import { buildRemoteServer } from '../src/server.js'
import { cleanup, frontmatter, makeService, setupService, type Fixture } from './helpers'
import { callTool, makeTelemetry, openSession } from './obs-helpers'

// Nessuna rete esterna: la coppia di chiavi nasce nel test e il JWKS è servito da un server HTTP
// locale su porta effimera (oppure si usa un file PEM).

const ISSUER = 'https://sso.example.test/realms/wiki'
const AUDIENCE = 'wiki-mcp'
const LEGACY = 'tok-legacy-0000000000'

let privateKey: CryptoKey
let publicKey: CryptoKey
let otherPrivateKey: CryptoKey
let jwk: JWK
let pem: string

beforeAll(async () => {
  const a = await generateKeyPair('RS256', { extractable: true })
  privateKey = a.privateKey
  publicKey = a.publicKey
  otherPrivateKey = (await generateKeyPair('RS256')).privateKey
  jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  pem = await exportSPKI(publicKey)
})

interface MintOptions {
  claims?: Record<string, unknown>
  issuer?: string
  audience?: string
  expiresIn?: string | number
  notBefore?: string | number
  key?: CryptoKey
  sub?: string | null
}

async function mint(o: MintOptions = {}): Promise<string> {
  const jwt = new SignJWT({
    preferred_username: 'anna',
    groups: ['hr'],
    ...o.claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(o.issuer ?? ISSUER)
    .setAudience(o.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(o.expiresIn ?? '5m')
  if (o.sub !== null) jwt.setSubject(o.sub ?? 'anna-sub')
  if (o.notBefore !== undefined) jwt.setNotBefore(o.notBefore)
  return jwt.sign(o.key ?? privateKey)
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')

let servers: http.Server[] = []
let fixture: Fixture | undefined
let tmp: string | undefined
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))))
  servers = []
  if (fixture) cleanup(fixture)
  fixture = undefined
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
})

async function listen(server: http.Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function jwksServer(): Promise<string> {
  const base = await listen(
    http.createServer((_req, res) =>
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ keys: [jwk] })),
    ),
  )
  return `${base}/certs`
}

function env(jwks: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { MCP_JWT_JWKS_URL: jwks, MCP_JWT_ISSUER: ISSUER, MCP_JWT_AUDIENCE: AUDIENCE, ...extra }
}

async function authFor(extra: Record<string, string> = {}, withLegacy = false) {
  const jwks = await jwksServer()
  return createAuthFromEnv(
    { ...env(jwks, extra), ...(withLegacy ? { MCP_HTTP_TOKEN: LEGACY } : {}) },
    ['hr', 'it'],
  ).authenticator
}

describe('JWT: verifica e mappatura sul Principal', () => {
  it('token valido: principal da sub, utente, gruppi, wiki e propose di default', async () => {
    const auth = await authFor()
    const r = await auth.verify!(await mint())
    expect(r.principal).toEqual({
      id: 'anna-sub',
      user: 'anna',
      groups: ['hr'],
      wikis: '*',
      propose: [],
      write: [],
    })
    expect(canPropose(r.principal!, 'hr')).toBe(false)
  })

  it('funziona anche con la chiave pubblica PEM da file', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-jwt-'))
    const file = path.join(tmp, 'pub.pem')
    fs.writeFileSync(file, pem)
    const { authenticator } = createAuthFromEnv(
      { MCP_JWT_PUBLIC_KEY_FILE: file, MCP_JWT_ISSUER: ISSUER },
      ['hr'],
    )
    expect((await authenticator.verify!(await mint())).principal?.id).toBe('anna-sub')
    expect((await authenticator.verify!(await mint({ key: otherPrivateKey }))).reason).toBe(
      'invalid-jwt',
    )
  })

  it('wikis e propose da ambiente', async () => {
    const auth = await authFor({ MCP_JWT_WIKIS: 'hr, it', MCP_JWT_PROPOSE: 'hr' })
    const p = (await auth.verify!(await mint())).principal!
    expect(p.wikis).toEqual(['hr', 'it'])
    expect(canPropose(p, 'hr')).toBe(true)
    expect(canPropose(p, 'it')).toBe(false)
    const star = await authFor({ MCP_JWT_PROPOSE: '*' })
    expect((await star.verify!(await mint())).principal?.propose).toBe('*')
  })

  it('scaduto: expired-token', async () => {
    const auth = await authFor()
    expect((await auth.verify!(await mint({ expiresIn: -3600 }))).reason).toBe('expired-token')
  })

  it('scaduto da meno della tolleranza (30s) è ancora valido, nbf futuro oltre la tolleranza no', async () => {
    const auth = await authFor()
    const now = Math.floor(Date.now() / 1000)
    expect((await auth.verify!(await mint({ expiresIn: now - 10 }))).principal).toBeDefined()
    expect((await auth.verify!(await mint({ expiresIn: now - 120 }))).reason).toBe('expired-token')
    expect((await auth.verify!(await mint({ notBefore: now + 3600 }))).reason).toBe('invalid-jwt')
  })

  it('issuer sbagliato, audience sbagliata, firma sbagliata', async () => {
    const auth = await authFor()
    expect((await auth.verify!(await mint({ issuer: 'https://evil.test' }))).reason).toBe(
      'invalid-jwt',
    )
    expect((await auth.verify!(await mint({ audience: 'altro' }))).reason).toBe('invalid-jwt')
    expect((await auth.verify!(await mint({ key: otherPrivateKey }))).reason).toBe('invalid-jwt')
    const tampered = (await mint()).split('.')
    tampered[1] = b64({ sub: 'admin', iss: ISSUER, aud: AUDIENCE, exp: 9999999999 })
    expect((await auth.verify!(tampered.join('.'))).reason).toBe('invalid-jwt')
  })

  it('senza exp o senza sub: rifiutato', async () => {
    const auth = await authFor()
    expect((await auth.verify!(await mint({ sub: null }))).reason).toBe('invalid-jwt')
    const noExp = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('x')
      .sign(privateKey)
    expect((await auth.verify!(noExp)).reason).toBe('invalid-jwt')
  })

  it('alg none è rifiutato', async () => {
    const auth = await authFor()
    const body = { sub: 'x', iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 300 }
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(body)}.`
    expect((await auth.verify!(none)).principal).toBeUndefined()
    const noneSig = `${b64({ alg: 'none' })}.${b64(body)}.AAAA`
    expect((await auth.verify!(noneSig)).reason).toBe('invalid-jwt')
  })

  it('HS256 firmato con la chiave pubblica come segreto è rifiutato (algorithm confusion)', async () => {
    const jwks = await jwksServer()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-jwt-'))
    const file = path.join(tmp, 'pub.pem')
    fs.writeFileSync(file, pem)
    const forged = await new SignJWT({ groups: ['admin'] })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('attacker')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(pem))
    for (const e of [{ MCP_JWT_PUBLIC_KEY_FILE: file, MCP_JWT_ISSUER: ISSUER }, env(jwks)]) {
      const { authenticator } = createAuthFromEnv(e, [])
      const r = await authenticator.verify!(forged)
      expect(r.principal).toBeUndefined()
      expect(r.reason).toBe('invalid-jwt')
    }
  })

  it('claim gruppi mancante: nessun gruppo (non vede pagine riservate)', async () => {
    const auth = await authFor()
    const t = await new SignJWT({ preferred_username: 'x' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('x1')
      .setExpirationTime('5m')
      .sign(privateKey)
    expect((await auth.verify!(t)).principal?.groups).toEqual([])
  })

  it('gruppi da claim annidato (realm_access.roles) e claim utente con fallback su sub', async () => {
    const auth = await authFor({ MCP_JWT_GROUPS_CLAIM: 'realm_access.roles' })
    const t = await mint({
      claims: { realm_access: { roles: ['admin', 'hr'] }, groups: ['ignorato'] },
    })
    expect((await auth.verify!(t)).principal?.groups).toEqual(['admin', 'hr'])
    const noUser = await mint({ claims: { preferred_username: undefined } })
    expect((await auth.verify!(noUser)).principal?.user).toBe('anna-sub')
    const custom = await authFor({ MCP_JWT_USER_CLAIM: 'email' })
    expect(
      (await custom.verify!(await mint({ claims: { email: 'a@b.test' } }))).principal?.user,
    ).toBe('a@b.test')
  })

  it('claimAt: percorsi a punti, nessun accesso al prototipo', () => {
    expect(claimAt({ a: { b: ['x'] } }, 'a.b')).toEqual(['x'])
    expect(claimAt({ 'a.b': 1 }, 'a.b')).toBe(1)
    expect(claimAt({ a: 1 }, 'a.b')).toBeUndefined()
    expect(claimAt({}, 'constructor.name')).toBeUndefined()
    expect(claimAt({}, '__proto__')).toBeUndefined()
  })

  it('JWKS non raggiungibile: jwt-unavailable (fail-closed)', async () => {
    const { authenticator } = createAuthFromEnv(env('http://127.0.0.1:9/certs'), [])
    expect((await authenticator.verify!(await mint())).reason).toBe('jwt-unavailable')
  })

  it('i motivi nuovi stanno nel vocabolario chiuso', () => {
    expect(AUTH_REASONS).toContain('invalid-jwt')
    expect(AUTH_REASONS).toContain('jwt-unavailable')
  })

  it('looksLikeJwt', () => {
    expect(looksLikeJwt('a.b.c')).toBe(true)
    expect(looksLikeJwt('a.b')).toBe(false)
    expect(looksLikeJwt('a..c')).toBe(false)
    expect(looksLikeJwt('a.b.c!')).toBe(false)
    expect(looksLikeJwt('tok-legacy-0000')).toBe(false)
  })
})

describe('JWT: configurazione e avvio', () => {
  const jwks = 'http://127.0.0.1:1/certs'
  it('il JWT da solo basta per avviare; senza nessuna credenziale no', () => {
    const s = createAuthFromEnv({ MCP_JWT_JWKS_URL: jwks, MCP_JWT_ISSUER: ISSUER }, [])
    expect(s.summary.join(' ')).toMatch(/JWT/)
    expect(s.warnings.join(' ')).toMatch(/MCP_JWT_AUDIENCE/)
    expect(s.warnings.join(' ')).not.toMatch(/solo il token legacy/)
    expect(() => createAuthFromEnv({}, [])).toThrow(ConfigError)
  })

  it('config invalida o incompleta: errore anche con altre credenziali', () => {
    const base = { MCP_HTTP_TOKEN: 'x' }
    const bad: Record<string, string>[] = [
      { MCP_JWT_JWKS_URL: jwks }, // issuer mancante
      { MCP_JWT_ISSUER: ISSUER }, // nessuna sorgente chiavi
      { MCP_JWT_AUDIENCE: 'a' }, // idem
      { MCP_JWT_JWKS_URL: jwks, MCP_JWT_PUBLIC_KEY_FILE: '/x.pem', MCP_JWT_ISSUER: ISSUER },
      { MCP_JWT_JWKS_URL: 'http://example.com/certs', MCP_JWT_ISSUER: ISSUER }, // http non loopback
      { MCP_JWT_JWKS_URL: 'non-un-url', MCP_JWT_ISSUER: ISSUER },
      { MCP_JWT_PUBLIC_KEY_FILE: '/non/esiste.pem', MCP_JWT_ISSUER: ISSUER },
      { MCP_JWT_JWKS_URL: jwks, MCP_JWT_ISSUER: ISSUER, MCP_JWT_WIKIS: 'fantasma' },
      {
        MCP_JWT_JWKS_URL: jwks,
        MCP_JWT_ISSUER: ISSUER,
        MCP_JWT_WIKIS: 'hr',
        MCP_JWT_PROPOSE: 'it',
      },
    ]
    for (const e of bad) {
      expect(() => createAuthFromEnv({ ...base, ...e }, ['hr', 'it'])).toThrow(ConfigError)
    }
  })

  it('un file che non è una chiave pubblica PEM è un errore di avvio', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-jwt-'))
    const file = path.join(tmp, 'x.pem')
    fs.writeFileSync(file, 'non una chiave')
    expect(() =>
      createAuthFromEnv({ MCP_JWT_PUBLIC_KEY_FILE: file, MCP_JWT_ISSUER: ISSUER }, []),
    ).toThrow(ConfigError)
  })

  it('senza JWT abilitato un token a forma di JWT segue il comportamento di sempre', async () => {
    const { authenticator } = createAuthFromEnv({ MCP_HTTP_TOKEN: LEGACY }, [])
    const r = await authenticator.verify!(await mint())
    expect(r.reason).toBe('invalid-token')
    expect((await authenticator.verify!(LEGACY)).principal).toEqual(LEGACY_PRINCIPAL)
  })
})

const FILES: Record<string, string> = {
  'concetti/aperto.md': frontmatter() + '# Aperto\n\nFatture di tutti.\n',
  'concetti/buste-paga.md':
    frontmatter({ extra: 'visibilita: riservata\ngruppi: [hr]' }) + '# Buste paga\n\nFatture HR.\n',
  'concetti/solo-admin.md':
    frontmatter({ extra: 'visibilita: riservata' }) + '# Solo admin\n\nFatture riservate.\n',
}

function toolResult(raw: string): unknown {
  const body = raw.startsWith('{')
    ? raw
    : (raw.split('\n').find((l) => l.startsWith('data: ')) ?? 'data: {}').slice(6)
  const text = (JSON.parse(body) as { result?: { content?: { text: string }[] } }).result
    ?.content?.[0]?.text
  return text === undefined ? null : JSON.parse(text)
}

async function startHttp() {
  fixture = setupService(FILES)
  const authenticator = await authFor({ MCP_JWT_GROUPS_CLAIM: 'realm_access.roles' }, true)
  const t = makeTelemetry()
  const mcp = buildRemoteServer(makeService(fixture.wikiDir, undefined, { name: 'hr' }), {
    exposeRaw: false,
    telemetry: t.tel,
  })
  const handler = createRequestHandler({
    auth: authenticator,
    limiter: new FailureRateLimiter({ maxFailures: 3, windowMs: 60_000 }),
    telemetry: t.tel,
    wikis: ['hr'],
    mcp: (_w, url, req, res, principal) =>
      runWithPrincipal(principal, () => mcp.startHTTP({ url, httpPath: url.pathname, req, res })),
  })
  const base = await listen(http.createServer((req, res) => void handler(req, res)))
  return { url: `${base}/mcp/hr`, base, ...t }
}

async function slugs(url: string, token: string): Promise<string[]> {
  const session = await openSession(url, token)
  const list = toolResult(await callTool(url, token, session, 'wikiListPages', {})) as {
    slug: string
  }[]
  return list.map((p) => p.slug).sort()
}

describe('JWT su HTTP (end to end)', () => {
  it('pagine riservate visibili in base ai gruppi del JWT; coesistenza col token legacy', async () => {
    const { url } = await startHttp()
    const hr = await mint({ claims: { realm_access: { roles: ['hr'] } } })
    const admin = await mint({ claims: { realm_access: { roles: ['admin'] } } })
    const nessuno = await mint({ claims: { realm_access: { roles: [] } } })

    expect(await slugs(url, hr)).toEqual(['concetti/aperto', 'concetti/buste-paga'])
    expect(await slugs(url, admin)).toEqual([
      'concetti/aperto',
      'concetti/buste-paga',
      'concetti/solo-admin',
    ])
    expect(await slugs(url, nessuno)).toEqual(['concetti/aperto'])
    expect(await slugs(url, LEGACY)).toEqual(['concetti/aperto'])
  })

  it('JWT non valido: 401 identico a un token sconosciuto, evento auth con motivo, rate limit, nessun token nei log', async () => {
    const { url, events, lines, tel } = await startHttp()
    const expired = await mint({ expiresIn: -3600 })
    const wrongIss = await mint({ issuer: 'https://evil.test' })
    const unknown = 'token-sconosciuto'
    const get = (t: string) =>
      fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${t}` } })
    const a = await get(expired)
    const b = await get(unknown)
    expect(a.status).toBe(401)
    expect(await a.text()).toBe(await b.text())
    const c = await get(wrongIss)
    expect(c.status).toBe(401)
    expect(events('auth').map((e) => e.reason)).toEqual([
      'expired-token',
      'invalid-token',
      'invalid-jwt',
    ])
    // Tre fallimenti = soglia: la richiesta successiva, anche con un JWT valido, è 429.
    expect((await get(await mint())).status).toBe(429)
    const out = lines.join('\n') + (await tel.metrics.renderText())
    for (const t of [expired, wrongIss]) {
      expect(out).not.toContain(t)
      expect(out).not.toContain(t.split('.')[1])
    }
    expect(out).toContain('reason="invalid-jwt"')
  })

  it('il token legacy non propone mai; il JWT propone solo con MCP_JWT_PROPOSE', async () => {
    const jwks = await jwksServer()
    const e = { ...env(jwks), MCP_HTTP_TOKEN: LEGACY }
    const noPropose = createAuthFromEnv(e, ['hr']).authenticator
    const withPropose = createAuthFromEnv({ ...e, MCP_JWT_PROPOSE: 'hr' }, ['hr']).authenticator
    const jwt = await mint()
    expect(canPropose((await noPropose.verify!(jwt)).principal!, 'hr')).toBe(false)
    expect(canPropose((await withPropose.verify!(jwt)).principal!, 'hr')).toBe(true)
    expect(canPropose((await withPropose.verify!(LEGACY)).principal!, 'hr')).toBe(false)
  })
})

describe('JWT: permesso write', () => {
  it('MCP_JWT_WRITE dà la scrittura solo alle wiki indicate (sottoinsieme di MCP_JWT_WIKIS); il legacy mai', async () => {
    const jwks = await jwksServer()
    const e = { ...env(jwks), MCP_HTTP_TOKEN: LEGACY }
    const none = createAuthFromEnv(e, ['hr', 'it']).authenticator
    const some = createAuthFromEnv({ ...e, MCP_JWT_WRITE: 'hr' }, ['hr', 'it']).authenticator
    const jwt = await mint()
    expect(canWriteWiki((await none.verify!(jwt)).principal!, 'hr')).toBe(false)
    expect(canWriteWiki((await some.verify!(jwt)).principal!, 'hr')).toBe(true)
    expect(canWriteWiki((await some.verify!(jwt)).principal!, 'it')).toBe(false)
    expect(canWriteWiki((await some.verify!(LEGACY)).principal!, 'hr')).toBe(false)
    expect(() =>
      createAuthFromEnv({ ...env(jwks), MCP_JWT_WIKIS: 'hr', MCP_JWT_WRITE: 'it' }, ['hr', 'it']),
    ).toThrow(/MCP_JWT_WRITE/)
    expect(() => createAuthFromEnv({ ...env(jwks), MCP_JWT_WRITE: 'fantasma' }, ['hr'])).toThrow(
      ConfigError,
    )
  })

  it('access.write per gruppo: vale solo con read; MCP_JWT_WRITE ignorata per quella wiki', async () => {
    const auth = await accessAuth(
      { hr: { read: ['lettori', 'editor'], propose: [], write: ['editor', 'esterni'] } },
      { MCP_JWT_WRITE: '*' },
    )
    const writes = async (groups: string[]) =>
      canWriteWiki(
        (await auth.authenticator.verify!(await mint({ claims: { groups } }))).principal!,
        'hr',
      )
    expect(await writes(['lettori'])).toBe(false)
    expect(await writes(['editor'])).toBe(true)
    expect(await writes(['esterni'])).toBe(false) // write senza read
  })
})

// --- Accesso per gruppo (campo `access` di WIKI_CONFIG) ---

type Policies = Record<string, WikiAccess>

async function accessAuth(
  access: Policies,
  extra: Record<string, string> = {},
  wikiNames = ['hr'],
) {
  const jwks = await jwksServer()
  const setup = createAuthFromEnv({ ...env(jwks, extra) }, wikiNames, {
    access: new Map(Object.entries(access)),
  })
  return setup
}

async function rights(auth: Awaited<ReturnType<typeof accessAuth>>, groups: string[]) {
  const p = (await auth.authenticator.verify!(await mint({ claims: { groups } }))).principal!
  return {
    read: ['hr', 'it'].filter((w) => p.wikis === '*' || p.wikis.includes(w)),
    propose: ['hr', 'it'].filter((w) => canPropose(p, w)),
  }
}

describe('JWT: accesso per gruppo per wiki', () => {
  const policy: Policies = {
    hr: { read: ['wiki-readers', 'wiki-editors'], propose: ['wiki-editors'] },
  }

  it('lettore: legge ma non propone; editor: legge e propone', async () => {
    const auth = await accessAuth(policy)
    expect(await rights(auth, ['wiki-readers'])).toEqual({ read: ['hr'], propose: [] })
    expect(await rights(auth, ['wiki-editors'])).toEqual({ read: ['hr'], propose: ['hr'] })
  })

  it('gruppo sconosciuto o nessun gruppo: nessun diritto sulle wiki con access', async () => {
    const auth = await accessAuth(policy)
    expect(await rights(auth, ['altro'])).toEqual({ read: [], propose: [] })
    expect(await rights(auth, [])).toEqual({ read: [], propose: [] })
  })

  it('propose senza read non è mai efficace', async () => {
    const auth = await accessAuth({ hr: { read: ['wiki-readers'], propose: ['wiki-editors'] } })
    expect(await rights(auth, ['wiki-editors'])).toEqual({ read: [], propose: [] })
    expect(await rights(auth, ['wiki-editors', 'wiki-readers'])).toEqual({
      read: ['hr'],
      propose: ['hr'],
    })
  })

  it('voce "*": qualunque principal JWT autenticato, anche senza gruppi', async () => {
    const auth = await accessAuth({ hr: { read: ['*'], propose: ['wiki-editors'] } })
    expect(await rights(auth, [])).toEqual({ read: ['hr'], propose: [] })
    expect(await rights(auth, ['wiki-editors'])).toEqual({ read: ['hr'], propose: ['hr'] })
    const all = await accessAuth({ hr: { read: ['*'], propose: ['*'] } })
    expect(await rights(all, [])).toEqual({ read: ['hr'], propose: ['hr'] })
  })

  it('liste vuote (o assenti): nessuno, nemmeno admin', async () => {
    const auth = await accessAuth({ hr: { read: [], propose: [] } })
    expect(await rights(auth, ['admin', 'wiki-editors', 'x'])).toEqual({ read: [], propose: [] })
    const parsed = parseWikiConfig([{ name: 'hr', wikiPath: 'w', access: {} }], '/tmp')
    expect(parsed[0].access).toEqual({ read: [], propose: [], write: [] })
  })

  it('wiki senza access: default di MCP_JWT_WIKIS / MCP_JWT_PROPOSE', async () => {
    const auth = await accessAuth(policy, {}, ['hr', 'it'])
    // "it" non ha access: default `*` per la lettura, nessuna proposta.
    expect(await rights(auth, ['altro'])).toEqual({ read: ['it'], propose: [] })
    const p = (await auth.authenticator.verify!(await mint({ claims: { groups: ['altro'] } })))
      .principal!
    expect(p.wikis).toEqual(['it'])
    const withEnv = await accessAuth(policy, { MCP_JWT_WIKIS: 'it', MCP_JWT_PROPOSE: 'it' }, [
      'hr',
      'it',
    ])
    expect(await rights(withEnv, ['altro'])).toEqual({ read: ['it'], propose: ['it'] })
    expect(await rights(withEnv, ['wiki-editors'])).toEqual({
      read: ['hr', 'it'],
      propose: ['hr', 'it'],
    })
  })

  it('wiki con access ignora MCP_JWT_WIKIS e MCP_JWT_PROPOSE', async () => {
    const auth = await accessAuth(policy, { MCP_JWT_WIKIS: '*', MCP_JWT_PROPOSE: '*' }, [
      'hr',
      'it',
    ])
    // hr: solo per gruppi; it (senza access): segue le variabili.
    expect(await rights(auth, ['altro'])).toEqual({ read: ['it'], propose: ['it'] })
    expect(await rights(auth, ['wiki-readers'])).toEqual({
      read: ['hr', 'it'],
      propose: ['it'],
    })
  })

  it('più wiki con politiche diverse', async () => {
    const auth = await accessAuth(
      {
        hr: { read: ['hr-users'], propose: [] },
        it: { read: ['it-users', 'hr-users'], propose: ['it-users'] },
      },
      {},
      ['hr', 'it'],
    )
    expect(await rights(auth, ['hr-users'])).toEqual({ read: ['hr', 'it'], propose: [] })
    expect(await rights(auth, ['it-users'])).toEqual({ read: ['it'], propose: ['it'] })
    expect(await rights(auth, ['hr-users', 'it-users'])).toEqual({
      read: ['hr', 'it'],
      propose: ['it'],
    })
  })

  it('admin: nessun accesso implicito alla wiki finché non è elencato', async () => {
    const without = await accessAuth(policy)
    expect(await rights(without, ['admin'])).toEqual({ read: [], propose: [] })
    const listed = await accessAuth({ hr: { read: ['admin'], propose: [] } })
    expect(await rights(listed, ['admin'])).toEqual({ read: ['hr'], propose: [] })
  })

  it('token legacy invariato: tutte le wiki, mai proposte', async () => {
    const jwks = await jwksServer()
    const { authenticator } = createAuthFromEnv({ ...env(jwks), MCP_HTTP_TOKEN: LEGACY }, ['hr'], {
      access: new Map(Object.entries(policy)),
    })
    const p = (await authenticator.verify!(LEGACY)).principal!
    expect(p).toEqual(LEGACY_PRINCIPAL)
  })

  it('JWT disabilitato con access presente: ignorato con un avviso, avvio ok', () => {
    const setup = createAuthFromEnv({ MCP_HTTP_TOKEN: LEGACY }, ['hr'], {
      access: new Map(Object.entries(policy)),
    })
    expect(setup.warnings.join('\n')).toMatch(/access.*hr.*JWT non è abilitato/)
    const none = createAuthFromEnv({ MCP_HTTP_TOKEN: LEGACY }, ['hr'])
    expect(none.warnings.join('\n')).not.toMatch(/access/)
  })
})

describe('WIKI_CONFIG: schema di access', () => {
  const base = { name: 'hr', wikiPath: 'w' }
  const parse = (access: unknown) => parseWikiConfig([{ ...base, access }], '/tmp')

  it('forma valida', () => {
    expect(parse({ read: ['a', '*'], propose: ['b'] })[0].access).toEqual({
      read: ['a', '*'],
      propose: ['b'],
      write: [],
    })
    expect(parseWikiConfig([base], '/tmp')[0].access).toBeUndefined()
  })

  it.each([
    ['chiave sconosciuta', { read: [], delete: [] }],
    ['read non è un array', { read: 'a' }],
    ['voce non stringa', { read: [1] }],
    ['voce vuota', { read: [''] }],
    ['voce con spazi ai bordi', { propose: [' a'] }],
    ['access non oggetto', ['a']],
    ['access null', null],
  ])('forma non valida (%s): errore di avvio', (_n, access) => {
    expect(() => parse(access)).toThrow(ConfigError)
  })
})

describe('JWT per gruppo su HTTP', () => {
  async function start(access: Policies, wikiNames: string[]) {
    fixture = setupService(FILES)
    const { authenticator } = await accessAuth(
      access,
      { MCP_JWT_GROUPS_CLAIM: 'groups' },
      wikiNames,
    )
    const t = makeTelemetry()
    const mcp = buildRemoteServer(makeService(fixture.wikiDir, undefined, { name: 'hr' }), {
      exposeRaw: false,
      telemetry: t.tel,
    })
    const handler = createRequestHandler({
      auth: authenticator,
      limiter: new FailureRateLimiter({ maxFailures: 100, windowMs: 60_000 }),
      telemetry: t.tel,
      wikis: wikiNames,
      mcp: async (w, url, req, res, principal) => {
        if (w !== 'hr') {
          res.writeHead(200).end('ok')
          return
        }
        await runWithPrincipal(principal, () =>
          mcp.startHTTP({ url, httpPath: url.pathname, req, res }),
        )
      },
    })
    const base = await listen(http.createServer((req, res) => void handler(req, res)))
    return { base, ...t }
  }

  it('admin elencato vede le pagine riservate; senza elenco non entra', async () => {
    const { base } = await start({ hr: { read: ['admin', 'hr'], propose: [] } }, ['hr'])
    const url = `${base}/mcp/hr`
    expect(await slugs(url, await mint({ claims: { groups: ['admin'] } }))).toEqual([
      'concetti/aperto',
      'concetti/buste-paga',
      'concetti/solo-admin',
    ])
    expect(await slugs(url, await mint({ claims: { groups: ['hr'] } }))).toEqual([
      'concetti/aperto',
      'concetti/buste-paga',
    ])
    const denied = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await mint({ claims: { groups: ['altro'] } })}` },
    })
    expect(denied.status).toBe(404)
  })

  it('wiki negata: 404 identico a una wiki inesistente, evento wiki-not-allowed', async () => {
    const { base, events } = await start({ hr: { read: ['hr-users'], propose: [] } }, ['hr', 'it'])
    const token = await mint({ claims: { groups: ['altro'] } })
    const get = (p: string) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    const denied = await get('/mcp/hr')
    const unknown = await get('/mcp/fantasma')
    expect(denied.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(await denied.text()).toBe(await unknown.text())
    expect(denied.headers.get('content-type')).toBe(unknown.headers.get('content-type'))
    expect(events('auth').map((e) => e.reason)).toEqual(['wiki-not-allowed', 'wiki-unknown'])
    // Una wiki senza access resta raggiungibile (default `*`).
    expect((await get('/mcp/it')).status).toBe(200)
  })
})
