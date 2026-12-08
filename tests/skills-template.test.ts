import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

// Le skill modello in src/docs/skills sono copiate dagli autori delle wiki: se sono rotte, lo sono
// ovunque. Si controlla che siano servibili (name = cartella, description) e che citino solo tool
// che il server espone davvero (i nomi dei tool sono le chiavi/id in src/tools).
const SKILLS_DIR = path.resolve(__dirname, '../src/docs/skills')
const TOOLS_DIR = path.resolve(__dirname, '../src/tools')

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? walk(p) : [p]
  })
}

const toolNames = new Set(
  fs
    .readdirSync(TOOLS_DIR)
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) =>
      [...fs.readFileSync(path.join(TOOLS_DIR, f), 'utf8').matchAll(/id: '(wiki[A-Za-z]+)'/g)].map(
        (m) => m[1],
      ),
    ),
)

const skillFolders = fs
  .readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)

describe('skill modello (src/docs/skills)', () => {
  it('ci sono wiki-ingest, wiki-query e wiki-lint', () => {
    expect(skillFolders.sort()).toEqual(['wiki-ingest', 'wiki-lint', 'wiki-query'])
  })

  it.each(skillFolders)('%s: SKILL.md ha name uguale alla cartella e una description', (folder) => {
    const text = fs.readFileSync(path.join(SKILLS_DIR, folder, 'SKILL.md'), 'utf8')
    const m = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text)
    expect(m, 'frontmatter name/description mancante').not.toBeNull()
    expect(m![1]).toBe(folder)
    expect(m![2].length).toBeGreaterThan(40)
  })

  it('i tool citati nelle skill esistono', () => {
    expect(toolNames.size).toBeGreaterThan(5)
    const cited = new Set<string>()
    for (const file of walk(SKILLS_DIR).filter((f) => f.endsWith('.md'))) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/\bwiki[A-Z][A-Za-z]+\b/g))
        cited.add(m[0])
    }
    expect(cited.size).toBeGreaterThan(5)
    expect([...cited].filter((t) => !toolNames.has(t))).toEqual([])
  })
})
