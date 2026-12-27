import { readFile } from 'node:fs/promises'
import {
  fail,
  originOf,
  publicFiles,
  resolveReplaced,
  transformReplaced,
  type AssetReplacer,
} from '@squeezekit/core'
import { COMPONENT, changeComponent, changeHtml, compilerLoader } from '@squeezekit/core/markup'
import { parseSync, type Plugin, type ResolvedConfig, type Rolldown } from 'vite'
import { VIDEO_FILE, createContext, type Context } from './context.ts'
import { videoChanger } from './markup.ts'
import { NAME, resolveOptions, type VideoOptions } from './options.ts'

export type { Effort, SmallOptions, VideoFormat, VideoOptions, VideoSettings } from './options.ts'

const VIDEO_ID = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv)(?:$|\?)/i
/** Files in the cache, by the short name that is the same on every computer. */
const SHORT_ID = /^\.\/[\da-f]{16}\/[^/]+$/
/** What the plugin looks for in markup. */
const TYPES = { pattern: VIDEO_FILE, name: 'video' }
const ELEMENTS = ['video']

/**
 * Makes videos smaller at build time, and adds posters. Works with the URLs you already use:
 * `<video>` and `<source>` elements, imports, `import.meta.glob`, `new URL(…, import.meta.url)`
 * and files in `public/`. Nothing changes in dev.
 *
 * @example
 * import { defineConfig } from 'vite'
 * import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'
 *
 * export default defineConfig({
 *   plugins: [squeezeVideo()],
 * })
 */
export function squeezeVideo(options: VideoOptions = {}): Plugin[] {
  const resolved = resolveOptions(options)
  if (resolved.disabled) return []

  let config: ResolvedConfig
  let context: Context
  let compiler: (name: string) => Promise<unknown>
  /** Videos in HTML files, so that `vite build --watch` notices when they change. */
  const inHtml = new Set<string>()

  const isServer = (hook: Rolldown.PluginContext): boolean => hook.environment.config.consumer === 'server'

  const replacer = (hook: Rolldown.PluginContext): AssetReplacer => ({
    pattern: VIDEO_FILE,
    config,
    inlines: (file) => context.inlines(file),
    async replace(file) {
      const video = await context.squeeze(file)
      if (video) hook.addWatchFile(file)
      return video
    },
    fail: (error, id, line) => fail(context.report, resolved.onError, error, id, line),
  })

  const videos: Plugin = {
    name: NAME,
    apply: 'build',
    enforce: 'pre',
    configResolved(final) {
      config = final
      context = createContext(resolved, final)
      compiler = compilerLoader(final.root)
    },
    buildStart() {
      // In watch mode, the videos can change between two builds.
      if (this.meta.watchMode) context = createContext(resolved, config)
    },
    resolveId: {
      filter: { id: [VIDEO_ID, SHORT_ID] },
      handler(id, importer, hookOptions) {
        const cached = context.cache.locate(id)
        if (cached) return cached.replaceAll('\\', '/') + (/\?.*$/.exec(id)?.[0] ?? '')
        if (!VIDEO_ID.test(id)) return undefined
        return resolveReplaced(this, [id, importer, hookOptions], replacer(this))
      },
    },
    transform: {
      filter: {
        id: { exclude: /[?&](?:raw|url)\b/ },
        code: /new\s+URL[\s\S]*\.(?:mp4|m4v|mov|webm|mkv|avi|ogv)\b/i,
      },
      handler(code, id) {
        return transformReplaced(this, code, id, replacer(this))
      },
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html, { filename }) =>
        changeHtml({
          code: html,
          id: filename,
          elements: ELEMENTS,
          types: TYPES,
          config,
          change: videoChanger(context, filename, html, (file) => inHtml.add(file)),
        }),
    },
    buildEnd() {
      // Vite gives us no way to do this while it reads the HTML.
      for (const file of inHtml) this.addWatchFile(file)
    },
  }

  const components: Plugin = {
    name: `${NAME}:components`,
    apply: 'build',
    enforce: 'pre',
    transform: {
      order: 'pre',
      filter: { id: { include: COMPONENT, exclude: /\/node_modules\// }, code: /<video\b/ },
      async handler(code, id) {
        const file = id.split('?')[0]!
        const output = await changeComponent({
          code,
          id: file,
          elements: ELEMENTS,
          types: TYPES,
          config,
          change: videoChanger(context, file, code, (video) => this.addWatchFile(video)),
          parse: parseSync,
          compiler,
          resolveId: async (url) => {
            const target = (await this.resolve(url, id))?.id.split('?')[0]
            // The other part of this plugin already gave the import a new file. A path to a new
            // file in the code comes from another instance.
            return target && target !== url ? (originOf(target) ?? target) : target
          },
          shorten: (created) => context.cache.shortName(created),
        })
        return (
          output && { code: output.toString(), map: output.generateMap({ hires: 'boundary', source: id }) }
        )
      },
    },
  }

  const output: Plugin = {
    name: `${NAME}:output`,
    apply: 'build',
    enforce: 'post',
    async generateBundle() {
      if (isServer(this) || !this.environment.config.build.copyPublicDir) return
      const files = await publicFiles(config, VIDEO_FILE)
      await Promise.all(
        files.map(async ({ file, name }) => {
          const video = await context.squeezePublic(file)
          // A file with the same name replaces the copy of the original.
          if (video) this.emitFile({ type: 'asset', fileName: name, source: await readFile(video) })
        }),
      )
    },
    closeBundle() {
      context.report.print()
    },
  }

  return [videos, components, output]
}

export default squeezeVideo
