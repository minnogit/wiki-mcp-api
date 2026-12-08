import fs from 'node:fs/promises'
import path from 'node:path'
import type { SkillFilesystem } from '@mastra/mcp'

/**
 * Skill servite via MCP (estensione `io.modelcontextprotocol/skills`): una cartella per wiki, con
 * una sottocartella per skill che contiene un `SKILL.md`. Le skill sono file di testo fuori da
 * `wiki/` e `raw/`: non hanno `visibilita`/`gruppi`, le vede chiunque raggiunga l'endpoint della
 * wiki (su HTTP lo decide già il token/JWT). Non metterci niente che una wiki riservata non
 * debba mostrare.
 */

/**
 * Filesystem di sola lettura confinato in `baseDir`: ogni percorso è risolto e deve restare
 * dentro la cartella (niente `..`, niente percorsi assoluti), i link simbolici non si seguono.
 */
export function createSkillsFilesystem(baseDir: string): SkillFilesystem {
  const root = path.resolve(baseDir)
  const resolve = (p: string): string => {
    const full = path.resolve(root, p.replace(/^\/+/, ''))
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new Error('percorso fuori dalla cartella delle skill')
    }
    return full
  }
  return {
    async readdir(p) {
      const entries = await fs.readdir(resolve(p), { withFileTypes: true })
      const out: { name: string; type: 'file' | 'directory' }[] = []
      for (const e of entries) {
        if (e.isSymbolicLink()) continue
        if (e.isDirectory()) out.push({ name: e.name, type: 'directory' })
        else if (e.isFile()) out.push({ name: e.name, type: 'file' })
      }
      return out
    },
    async readFile(p) {
      const full = resolve(p)
      const st = await fs.lstat(full)
      if (!st.isFile()) throw new Error('non è un file regolare')
      return fs.readFile(full)
    },
  }
}
