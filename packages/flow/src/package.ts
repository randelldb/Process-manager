import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FlowDefinition } from './definition.ts'
import type { FlowTest } from './test-case.ts'

/** All files of a flow, by their path inside the package. */
export type FlowFiles = Record<string, string>

export interface Skill {
  /** The name of the skill's folder, which is also its name in SKILL.md. */
  name: string
  description: string
  body: string
}

/** A flow whose files have passed validation. */
export interface Flow {
  definition: FlowDefinition
  files: FlowFiles
  skills: Record<string, Skill>
  tests: FlowTest[]
}

export function checksum(files: FlowFiles): string {
  const sorted = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
}

/** Reads a flow folder. Links are refused, so a package cannot pull in files from outside it. */
export async function readFlowFolder(folder: string): Promise<FlowFiles> {
  const files: FlowFiles = {}
  const visit = async (prefix: string): Promise<void> => {
    for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files[path] = decode(path, await readFile(join(folder, path)))
      else throw new Error(`${path} is a link or a special file, which a flow cannot contain`)
    }
  }
  await visit('')
  return files
}

function decode(path: string, bytes: Uint8Array): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (!text.includes('\u0000')) return text
  } catch { /* reported below */ }
  throw new Error(`${path} is not a UTF-8 text file`)
}

/** The file behind a script tool: script:<skill>/<file> is skills/<skill>/scripts/<file>. */
export function scriptToolPath(use: string): string | null {
  const match = /^script:([^/]+)\/(.+)$/.exec(use)
  return match ? `skills/${match[1]}/scripts/${match[2]}` : null
}

export function skillName(use: string): string {
  return use.replace(/^skills\//, '')
}
