import { readFileSync } from 'node:fs'
import { createPublicKey, type KeyObject } from 'node:crypto'
import { createRemoteJWKSet, decodeProtectedHeader, errors, jwtVerify } from 'jose'
import type { JWTVerifyGetKey } from 'jose'
import { ConfigError, type WikiAccess } from './config.js'
import type { Principal } from './auth.js'

/**
 * Autenticazione opzionale con JWT Bearer (OIDC, es. Keycloak). Produce lo stesso `Principal`
 * dei token per utente. Fail-closed: qualunque dubbio (firma, algoritmo, claim, chiave non
 * raggiungibile) è un rifiuto. Mai il token né i claim finiscono nei log: solo un motivo chiuso.
 */

/** Solo algoritmi asimmetrici. `none` e `HS*` non sono mai accettati (algorithm confusion). */
export const JWT_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const

export const JWT_CLOCK_TOLERANCE_SECONDS = 30
const MAX_TOKEN_CHARS = 8192
const MAX_FIELD_CHARS = 200

export type JwtFailure = 'invalid-jwt' | 'expired-token' | 'jwt-unavailable'

export interface JwtConfig {
  /** Chiavi pubbliche: JWKS remoto o chiave PEM (esattamente una delle due). */
  jwksUrl?: string
  publicKeyFile?: string
  issuer: string
  audience?: string
  groupsClaim: string
  userClaim: string
  wikis: readonly string[] | '*'
  propose: readonly string[] | '*'
  write: readonly string[] | '*'
  /**
   * Politica per gruppo, per le sole wiki che hanno `access` (WIKI_CONFIG). Le altre wiki
   * restano governate da `wikis` / `propose`. Vuota = comportamento storico.
   */
  access: ReadonlyMap<string, WikiAccess>
  /** Tutte le wiki configurate (serve a calcolare l'elenco quando c'è almeno un `access`). */
  wikiNames: readonly string[]
}

export interface JwtVerifier {
  /** Principal del JWT, oppure il motivo (solo per l'audit). */
  verify(token: string): Promise<{ principal: Principal } | { reason: JwtFailure }>
}

export interface JwtVerifierOptions {
  /** Chiave già pronta (test); altrimenti da `jwksUrl` / `publicKeyFile`. */
  getKey?: JWTVerifyGetKey | KeyObject
  now?: () => Date
}

const B64URL = /^[A-Za-z0-9_-]+$/

/** Tre parti base64url separate da punti: l'aspetto di un JWT (non ne prova la validità). */
export function looksLikeJwt(token: string): boolean {
  if (token.length > MAX_TOKEN_CHARS) return false
  const parts = token.split('.')
  return parts.length === 3 && parts.every((p) => p.length > 0 && B64URL.test(p))
}

function list(raw: string | undefined, fallback: string): readonly string[] | '*' {
  const value = raw?.trim() ? raw.trim() : fallback
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
  if (items.includes('*')) return '*'
  return Object.freeze([...new Set(items)])
}

/** Nomi di wiki espliciti: devono esistere (come nel file dei token). */
function checkWikiNames(
  label: string,
  names: readonly string[] | '*',
  wikiNames: readonly string[] | undefined,
): void {
  if (names === '*' || !wikiNames) return
  for (const n of names) {
    if (!wikiNames.includes(n)) {
      throw new ConfigError(`${label}: la wiki "${n}" non esiste nella configurazione.`)
    }
  }
}

/**
 * Configurazione JWT dall'ambiente, o `undefined` se il JWT non è abilitato (nessuna variabile
 * `MCP_JWT_*`). Abilitato ma incompleto o incoerente = `ConfigError`: mai un avvio a metà.
 */
export function jwtConfigFromEnv(
  env: NodeJS.ProcessEnv,
  wikiNames?: readonly string[],
  access: ReadonlyMap<string, WikiAccess> = new Map(),
): JwtConfig | undefined {
  const get = (k: string) => env[k]?.trim() || undefined
  const jwksUrl = get('MCP_JWT_JWKS_URL')
  const publicKeyFile = get('MCP_JWT_PUBLIC_KEY_FILE')
  const others = [
    'MCP_JWT_ISSUER',
    'MCP_JWT_AUDIENCE',
    'MCP_JWT_GROUPS_CLAIM',
    'MCP_JWT_USER_CLAIM',
    'MCP_JWT_WIKIS',
    'MCP_JWT_PROPOSE',
    'MCP_JWT_WRITE',
  ].filter((k) => get(k) !== undefined)
  if (!jwksUrl && !publicKeyFile) {
    if (others.length > 0) {
      throw new ConfigError(
        `JWT configurato in modo incompleto (${others.join(', ')}): serve MCP_JWT_JWKS_URL oppure MCP_JWT_PUBLIC_KEY_FILE.`,
      )
    }
    return undefined
  }
  if (jwksUrl && publicKeyFile) {
    throw new ConfigError(
      'MCP_JWT_JWKS_URL e MCP_JWT_PUBLIC_KEY_FILE sono alternative: imposta una sola delle due.',
    )
  }
  const issuer = get('MCP_JWT_ISSUER')
  if (!issuer) throw new ConfigError('MCP_JWT_ISSUER è obbligatorio quando il JWT è abilitato.')
  if (jwksUrl) {
    let u: URL
    try {
      u = new URL(jwksUrl)
    } catch {
      throw new ConfigError('MCP_JWT_JWKS_URL non è un URL valido.')
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
      throw new ConfigError('MCP_JWT_JWKS_URL deve essere https (http solo verso loopback).')
    }
  }
  const wikis = list(env.MCP_JWT_WIKIS, '*')
  const propose = list(env.MCP_JWT_PROPOSE, '')
  const write = list(env.MCP_JWT_WRITE, '')
  checkWikiNames('MCP_JWT_WIKIS', wikis, wikiNames)
  checkWikiNames('MCP_JWT_PROPOSE', propose, wikiNames)
  checkWikiNames('MCP_JWT_WRITE', write, wikiNames)
  for (const [name, value] of [
    ['MCP_JWT_PROPOSE', propose],
    ['MCP_JWT_WRITE', write],
  ] as const) {
    if (value === '*' || wikis === '*') continue
    for (const n of value) {
      if (!wikis.includes(n)) {
        throw new ConfigError(`${name}: la wiki "${n}" non è in MCP_JWT_WIKIS.`)
      }
    }
  }
  return {
    jwksUrl,
    publicKeyFile,
    issuer,
    audience: get('MCP_JWT_AUDIENCE'),
    groupsClaim: get('MCP_JWT_GROUPS_CLAIM') ?? 'groups',
    userClaim: get('MCP_JWT_USER_CLAIM') ?? 'preferred_username',
    wikis,
    propose,
    write,
    access,
    wikiNames: wikiNames ?? [],
  }
}

const matches = (entries: readonly string[], groups: readonly string[]): boolean =>
  entries.includes('*') || entries.some((e) => groups.includes(e))

/**
 * Wiki leggibili, proponibili e scrivibili da un principal JWT con questi gruppi. Le wiki con
 * `access` si decidono solo dai gruppi (MCP_JWT_WIKIS / MCP_JWT_PROPOSE / MCP_JWT_WRITE sono
 * ignorate per loro; il gruppo `admin` non dà accesso implicito); le altre seguono le variabili.
 * `propose` e `write` senza `read` non sono mai efficaci. Senza nessun `access` si restituiscono
 * i valori delle variabili, invariati.
 */
export function resolveJwtAccess(
  config: JwtConfig,
  groups: readonly string[],
): {
  wikis: readonly string[] | '*'
  propose: readonly string[] | '*'
  write: readonly string[] | '*'
} {
  if (config.access.size === 0)
    return { wikis: config.wikis, propose: config.propose, write: config.write }
  const has = (v: readonly string[] | '*', n: string) => v === '*' || v.includes(n)
  const wikis: string[] = []
  const propose: string[] = []
  const write: string[] = []
  for (const name of config.wikiNames) {
    const policy = config.access.get(name)
    const read = policy ? matches(policy.read, groups) : has(config.wikis, name)
    if (!read) continue
    wikis.push(name)
    if (policy ? matches(policy.propose, groups) : has(config.propose, name)) propose.push(name)
    if (policy ? matches(policy.write ?? [], groups) : has(config.write, name)) write.push(name)
  }
  return {
    wikis: Object.freeze(wikis),
    propose: Object.freeze(propose),
    write: Object.freeze(write),
  }
}

/** Valore di un claim da un percorso a punti (`realm_access.roles`); prima il nome letterale. */
export function claimAt(payload: Record<string, unknown>, claimPath: string): unknown {
  if (Object.hasOwn(payload, claimPath)) return payload[claimPath]
  let cur: unknown = payload
  for (const key of claimPath.split('.')) {
    if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return undefined
    if (!Object.hasOwn(cur, key)) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

function groupsOf(value: unknown): string[] {
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return raw
    .filter((g): g is string => typeof g === 'string' && g !== '' && g.length <= MAX_FIELD_CHARS)
    .slice(0, 200)
}

function oneString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= MAX_FIELD_CHARS
    ? value
    : undefined
}

function loadKey(config: JwtConfig, options: JwtVerifierOptions): JWTVerifyGetKey | KeyObject {
  if (options.getKey) return options.getKey
  if (config.publicKeyFile) {
    let key: KeyObject
    try {
      key = createPublicKey(readFileSync(config.publicKeyFile))
    } catch {
      throw new ConfigError(
        'MCP_JWT_PUBLIC_KEY_FILE: file illeggibile o non è una chiave pubblica PEM.',
      )
    }
    if (key.type !== 'public')
      throw new ConfigError('MCP_JWT_PUBLIC_KEY_FILE: serve una chiave pubblica.')
    return key
  }
  return createRemoteJWKSet(new URL(config.jwksUrl!), {
    timeoutDuration: 5000,
    cooldownDuration: 30_000,
    cacheMaxAge: 600_000,
  })
}

export function createJwtVerifier(
  config: JwtConfig,
  options: JwtVerifierOptions = {},
): JwtVerifier {
  const key = loadKey(config, options)

  async function verify(token: string) {
    if (!looksLikeJwt(token)) return { reason: 'invalid-jwt' as const }
    try {
      const alg = decodeProtectedHeader(token).alg
      if (!(JWT_ALGORITHMS as readonly string[]).includes(alg ?? '')) {
        return { reason: 'invalid-jwt' as const }
      }
      const verifyOptions = {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: [...JWT_ALGORITHMS],
        clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
        currentDate: options.now?.(),
        requiredClaims: ['exp'],
      }
      const { payload } =
        typeof key === 'function'
          ? await jwtVerify(token, key, verifyOptions)
          : await jwtVerify(token, key, verifyOptions)
      const sub = oneString(payload.sub)
      if (!sub) return { reason: 'invalid-jwt' as const }
      const groups = Object.freeze(groupsOf(claimAt(payload, config.groupsClaim)))
      const rights = resolveJwtAccess(config, groups)
      const principal: Principal = Object.freeze({
        id: sub,
        user: oneString(claimAt(payload, config.userClaim)) ?? sub,
        groups,
        wikis: rights.wikis,
        propose: rights.propose,
        write: rights.write,
      })
      return { principal }
    } catch (error) {
      if (error instanceof errors.JWTExpired) return { reason: 'expired-token' as const }
      // Chiavi non raggiungibili: errore operativo, distinto nell'audit, per il client resta 401.
      if (
        error instanceof errors.JWKSTimeout ||
        (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC') ||
        !(error instanceof errors.JOSEError)
      ) {
        return { reason: 'jwt-unavailable' as const }
      }
      return { reason: 'invalid-jwt' as const }
    }
  }

  return { verify }
}
