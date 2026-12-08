import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseWikiConfig, loadWikis } from '../src/config.js'
import { skillsOption } from '../src/server.js'
import { createSkillsFilesystem } from '../src/skills.js'
import type { WikiService } from '../src/wiki/service.js'
import { cleanup, setupService } from './helpers.js'

const dirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mcp-skills-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function skillsTree(): string {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'demo', 'references'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: Skill di prova\n---\n# Demo\n',
  )
  fs.writeFileSync(path.join(dir, 'demo', 'references', 'a.md'), 'rif')
  return dir
}

describe('configurazione delle skill', () => {
  it('skillsPath di WIKI_CONFIG è risolto rispetto alla cartella del file', () => {
    const [w] = parseWikiConfig([{ name: 'a', wikiPath: 'w', skillsPath: 'skills' }], '/srv/x')
    expect(w.skillsDir).toBe(path.resolve('/srv/x', 'skills'))
  })

  it('senza skillsPath il campo non c è (nessuna skill montata)', () => {
    const [w] = parseWikiConfig([{ name: 'a', wikiPath: 'w' }], '/srv/x')
    expect('skillsDir' in w).toBe(false)
  })

  it('skillsPath vuoto è un errore', () => {
    expect(() => parseWikiConfig([{ name: 'a', wikiPath: 'w', skillsPath: '' }], '/srv/x')).toThrow(
      /skillsPath/,
    )
  })

  it('WIKI_SKILLS_PATH vale per la wiki singola; vuoto è ignorato', () => {
    expect(loadWikis({ WIKI_SKILLS_PATH: '/srv/s' })[0].skillsDir).toBe(path.resolve('/srv/s'))
    expect('skillsDir' in loadWikis({ WIKI_SKILLS_PATH: '  ' })[0]).toBe(false)
    expect('skillsDir' in loadWikis({})[0]).toBe(false)
  })
})

describe('createSkillsFilesystem', () => {
  it('elenca cartelle e file e legge i file', async () => {
    const fsys = createSkillsFilesystem(skillsTree())
    expect(await fsys.readdir('')).toEqual([{ name: 'demo', type: 'directory' }])
    const inner = await fsys.readdir('demo')
    expect(inner.map((e) => `${e.name}:${e.type}`).sort()).toEqual([
      'SKILL.md:file',
      'references:directory',
    ])
    expect(String(await fsys.readFile('/demo/references/a.md'))).toBe('rif')
  })

  it('non esce dalla cartella: .. e percorsi assoluti sono rifiutati', async () => {
    const dir = skillsTree()
    fs.writeFileSync(path.join(path.dirname(dir), 'segreto.txt'), 'x')
    const fsys = createSkillsFilesystem(dir)
    await expect(fsys.readFile('../segreto.txt')).rejects.toThrow(/fuori dalla cartella/)
    await expect(fsys.readdir('demo/../..')).rejects.toThrow(/fuori dalla cartella/)
    // il `/` iniziale è relativo alla cartella delle skill, non alla radice del filesystem
    await expect(fsys.readFile('/etc/passwd')).rejects.toThrow()
  })

  it('i link simbolici non si seguono né si elencano', async () => {
    const dir = skillsTree()
    const outside = path.join(tmp(), 'fuori.md')
    fs.writeFileSync(outside, 'segreto')
    fs.symlinkSync(outside, path.join(dir, 'demo', 'link.md'))
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'dirlink'))
    const fsys = createSkillsFilesystem(dir)
    expect((await fsys.readdir('demo')).map((e) => e.name)).not.toContain('link.md')
    expect((await fsys.readdir('')).map((e) => e.name)).not.toContain('dirlink')
    await expect(fsys.readFile('demo/link.md')).rejects.toThrow()
  })
})

// Lo stdio vero (protocollo 2026-07-28, ogni richiesta porta la sua busta in _meta).
interface Rpc {
  result?: { skills?: { frontmatter: { name: string } }[]; contents?: { text: string }[] }
  error?: unknown
}

async function stdioCall(
  env: Record<string, string>,
  requests: { id: number; method: string; params?: object }[],
): Promise<Map<number, Rpc>> {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 't', version: '0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/stdio.ts'], {
    cwd: path.resolve(__dirname, '..'),
    env: { PATH: process.env.PATH, ...env },
  })
  let out = ''
  child.stdout.on('data', (d: Buffer) => (out += d.toString()))
  for (const r of requests) {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: r.id,
        method: r.method,
        params: { ...r.params, _meta: meta },
      }) + '\n',
    )
  }
  const last = requests[requests.length - 1].id
  const deadline = Date.now() + 20_000
  while (!new RegExp(`"id":${last}[,}]`).test(out) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 50))
  child.kill('SIGTERM')
  await new Promise((r) => child.once('close', r))
  const rows = new Map<number, Rpc>()
  for (const line of out.split('\n').filter(Boolean)) {
    const m = JSON.parse(line) as Rpc & { id?: number }
    if (typeof m.id === 'number') rows.set(m.id, m)
  }
  return rows
}

describe('skill su stdio', () => {
  it('con WIKI_SKILLS_PATH le skill sono elencate e leggibili', async () => {
    const fx = setupService()
    const skills = skillsTree()
    try {
      const rows = await stdioCall(
        { WIKI_PATH: fx.wikiDir, RAW_PATH: fx.rawDir, WIKI_SKILLS_PATH: skills },
        [
          { id: 1, method: 'skills/list' },
          { id: 2, method: 'resources/read', params: { uri: 'skill://demo/references/a.md' } },
        ],
      )
      expect(rows.get(1)?.result?.skills?.map((s) => s.frontmatter.name)).toEqual(['demo'])
      expect(rows.get(2)?.result?.contents?.[0]?.text).toBe('rif')
    } finally {
      cleanup(fx)
    }
  })

  it('senza WIKI_SKILLS_PATH il server non serve skill', async () => {
    const fx = setupService()
    try {
      const rows = await stdioCall({ WIKI_PATH: fx.wikiDir, RAW_PATH: fx.rawDir }, [
        { id: 1, method: 'skills/list' },
      ])
      // nessuna cartella configurata: niente skill (errore o elenco vuoto, mai una skill)
      expect(rows.get(1)?.result?.skills ?? []).toEqual([])
    } finally {
      cleanup(fx)
    }
  })
})

describe('skillsOption: cartella configurata ma assente', () => {
  function withSkillsDir(svc: WikiService, skillsDir?: string): WikiService {
    return { ...svc, context: { ...svc.context, skillsDir } }
  }
  function fakeLogger() {
    const warns: { event: string; fields?: Record<string, unknown> }[] = []
    const noop = () => undefined
    return {
      warns,
      logger: {
        debug: noop,
        info: noop,
        warn: (event: string, fields?: Record<string, unknown>) => warns.push({ event, fields }),
        error: noop,
        always: noop,
        level: 'info' as const,
        format: 'json' as const,
      },
    }
  }

  it('senza skillsDir: niente skill e nessun avviso', () => {
    const fx = setupService()
    const { logger, warns } = fakeLogger()
    try {
      expect(skillsOption(withSkillsDir(fx.svc), logger)).toEqual({})
      expect(warns).toEqual([])
    } finally {
      cleanup(fx)
    }
  })

  it('cartella inesistente: niente skill e un avviso con wiki e percorso', () => {
    const fx = setupService()
    const { logger, warns } = fakeLogger()
    const missing = path.join(tmp(), 'non-esiste')
    try {
      expect(skillsOption(withSkillsDir(fx.svc, missing), logger)).toEqual({})
      expect(warns).toHaveLength(1)
      expect(warns[0].event).toBe('skills-dir-missing')
      expect(warns[0].fields).toMatchObject({ wiki: fx.svc.context.name, path: missing })
    } finally {
      cleanup(fx)
    }
  })

  it('un file al posto della cartella vale come assente', () => {
    const fx = setupService()
    const { logger, warns } = fakeLogger()
    const file = path.join(tmp(), 'skills')
    fs.writeFileSync(file, 'x')
    try {
      expect(skillsOption(withSkillsDir(fx.svc, file), logger)).toEqual({})
      expect(warns).toHaveLength(1)
    } finally {
      cleanup(fx)
    }
  })

  it('cartella esistente: skill montate, nessun avviso', () => {
    const fx = setupService()
    const { logger, warns } = fakeLogger()
    try {
      expect(skillsOption(withSkillsDir(fx.svc, skillsTree()), logger).skills).toBeDefined()
      expect(warns).toEqual([])
    } finally {
      cleanup(fx)
    }
  })

  it('su stdio con cartella assente: nessun ENOENT da skills/list e i tool funzionano', async () => {
    const fx = setupService()
    try {
      const rows = await stdioCall(
        {
          WIKI_PATH: fx.wikiDir,
          RAW_PATH: fx.rawDir,
          WIKI_SKILLS_PATH: path.join(tmp(), 'non-esiste'),
        },
        [
          { id: 1, method: 'skills/list' },
          { id: 2, method: 'tools/list' },
        ],
      )
      // niente skill montate: il metodo non è servito, ma non c'è più l'ENOENT sulla cartella
      expect(JSON.stringify(rows.get(1)?.error ?? '')).not.toMatch(/ENOENT|scandir/)
      expect(rows.get(1)?.result?.skills ?? []).toEqual([])
      expect(rows.get(2)?.error).toBeUndefined()
    } finally {
      cleanup(fx)
    }
  })
})
