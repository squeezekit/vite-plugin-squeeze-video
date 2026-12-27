import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'
import { OPTION_NAMES, resolveOptions } from '../src/options.ts'

const root = path.join(import.meta.dirname, '..')
const read = (file: string): Promise<string> => readFile(path.join(root, file), 'utf8')
const skill = 'skills/squeezekit-video'
const copies = ['options.md', 'how-it-works.md']
const documents = [
  'README.md',
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'llms.txt',
  `${skill}/SKILL.md`,
  ...copies.flatMap((name) => [`docs/${name}`, `${skill}/references/${name}`]),
]
const texts = new Map(await Promise.all(documents.map(async (file) => [file, await read(file)] as const)))
const options = texts.get('docs/options.md')!

const withoutCode = (text: string): string => text.replace(/^( *)```[\s\S]*?^\1```$/gm, '')

/** The anchors GitHub creates for headings. The second one with the same name gets `-1`. */
function anchors(text: string): Set<string> {
  const found = new Set<string>()
  for (const [, title] of withoutCode(text).matchAll(/^#+ (.+)$/gm)) {
    const name = title!
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replaceAll(' ', '-')
    let anchor = name
    for (let i = 1; found.has(anchor); i++) anchor = `${name}-${i}`
    found.add(anchor)
  }
  return found
}

describe('docs/options.md', () => {
  it('describes every option with its default', () => {
    const { videos, ...defaults } = resolveOptions({}, {})
    const real: Record<string, unknown> = { ...defaults, videos: Object.fromEntries(videos.entries()) }
    const documented = options.split(/^### /m).slice(1)
    const names = documented.map((section) => /^`(\w+)`/.exec(section)![1]!)
    expect(names.toSorted()).toEqual([...OPTION_NAMES].toSorted())
    for (const [i, section] of documented.entries()) {
      const value = /^\*\*Default:\*\* `(.+)`$/m.exec(section)![1]!
      // As JSON, to get plain objects of this realm. `undefined` becomes `null`.
      const json = vm.runInNewContext(`JSON.stringify([${value}])`) as string
      expect([names[i], JSON.parse(json)]).toEqual([names[i], [real[names[i]!] ?? null]])
    }
  })

  it('lists the environment variables the code reads', async () => {
    const find = (text: string, pattern: RegExp) =>
      [...new Set([...text.matchAll(pattern)].map(([, name]) => name))].toSorted()
    const used = find(await read('src/options.ts'), /\$\{ENV\}([A-Z_]+)/g)
    expect(used.length).toBeGreaterThan(0)
    expect(find(options, /SQUEEZEKIT_VIDEO_([A-Z_]+)/g)).toEqual(used)
  })
})

it('links lead to files and headings that exist', () => {
  const broken: string[] = []
  for (const [file, text] of texts) {
    for (const [, link] of withoutCode(text).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(link!)) continue
      const [target, anchor] = link!.split('#')
      const resolved = target ? path.posix.join(path.posix.dirname(file), target) : file
      const missing = !existsSync(path.join(root, resolved))
      if (missing || (anchor && !anchors(texts.get(resolved) ?? '').has(anchor)))
        broken.push(`${file}: ${link}`)
    }
  }
  expect(broken).toEqual([])
})

it('examples use options that exist', async () => {
  const { default: squeezeVideo } = await import('../src/index.ts')
  let examples = 0
  for (const text of texts.values()) {
    for (const [, code] of text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)) {
      const call = /squeezeVideo\((\{[\s\S]*?\})\)$/m.exec(code!)
      if (!call) continue
      examples++
      expect(() => squeezeVideo(vm.runInNewContext(`(${call[1]})`) as object)).not.toThrow()
    }
  }
  expect(examples).toBeGreaterThan(1)
})

describe('the skill', () => {
  it('has a copy of the documents', () => {
    for (const name of copies)
      expect(texts.get(`${skill}/references/${name}`)).toBe(texts.get(`docs/${name}`))
  })

  it('follows the format that tools expect', () => {
    const [, name, description] = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(
      texts.get(`${skill}/SKILL.md`)!,
    )!
    expect(name).toBe(path.basename(skill))
    expect(description!.length).toBeLessThanOrEqual(1024)
    // An unquoted YAML value must not contain these.
    expect(description).not.toMatch(/: | #/)
  })

  it('only shows settings that exist', async () => {
    const plugin = await import('../src/index.ts')
    const rows = [...texts.get(`${skill}/SKILL.md`)!.matchAll(/^\| .+? +\| (.+?) +\|$/gm)].slice(2)
    const settings = rows.flatMap(([, cell]) => [...cell!.matchAll(/`(\w+: .+?)`/g)].map(([, code]) => code))
    expect(settings.length).toBeGreaterThan(4)
    for (const code of settings)
      expect(() => plugin.default(vm.runInNewContext(`({ ${code} })`) as object)).not.toThrow()
  })
})
