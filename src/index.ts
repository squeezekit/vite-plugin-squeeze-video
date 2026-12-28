import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  fail,
  originOf,
  publicFiles,
  resolveReplaced,
  stopPrefetching,
  transformReplaced,
  withPublicDir,
  type AssetReplacer,
  type FileTypes,
} from '@squeezekit/core'
import {
  COMPONENT,
  changeComponent,
  changeHtml,
  compilerLoader,
  type ChangeElement,
} from '@squeezekit/core/markup'
import { normalizePath, parseSync, type Plugin, type ResolvedConfig, type Rolldown } from 'vite'
import { GIF_FILE } from './analyze.ts'
import { VIDEO_FILE, createContext, forDev, forLibrary, type Context } from './context.ts'
import { videoChanger } from './markup.ts'
import { NAME, resolveOptions, type VideoOptions } from './options.ts'
import { PLAYLIST_FILE, streamIn, writeParts, writeStream, type Stream } from './stream.ts'

export type {
  Effort,
  SmallOptions,
  StreamingOptions,
  VideoFormat,
  VideoOptions,
  VideoSettings,
} from './options.ts'

const VIDEO_ID = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv)(?:$|\?)/i
/** Files in the cache, by the short name that is the same on every computer. */
const SHORT_ID = /^\.\/[\da-f]{16}\/[^/]+$/
/** What the plugin looks for in markup. A script that loads a GIF probably shows it in an `<img>`. */
const TYPES = { pattern: new RegExp(`${VIDEO_FILE.source}|${GIF_FILE.source}`, 'i'), name: 'video' }
const GIFS = { pattern: GIF_FILE, name: 'GIF' }
/** Components that import the files of their elements. */
const IMPORTS = /\.(?:[jt]sx|svelte)$/
const HAS_GIF = /\.gif\b/i
const ELEMENTS = ['video']

/**
 * Makes videos smaller at build time, and adds posters. Works with the URLs you already use:
 * `<video>` and `<source>` elements, imports, `import.meta.glob`, `new URL(…, import.meta.url)`
 * and files in `public/`. In dev, only GIF files in `<video>` change, because no browser plays them.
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

  /** In dev, HTML and Vue cannot import a file. This URL also works for a cache outside of the root. */
  const devUrl = (file: string): string =>
    encodeURI(`/@fs/${normalizePath(file).replace(/^\//, '')}`).replace(/[?#]/g, encodeURIComponent)

  /** Vite cannot tell the user of a library where a file is, and puts it into the script as text. */
  const asText = (file: string): string => {
    const type = GIF_FILE.test(file) ? 'image/gif' : file.endsWith('.webm') ? 'video/webm' : 'video/mp4'
    return `data:${type};base64,${readFileSync(file, 'base64')}`
  }

  const changer = (file: string, code: string, watch: (file: string) => void): ChangeElement => {
    const isLibrary = config.command === 'build' && Boolean(config.build.lib)
    const change = videoChanger(isLibrary ? forLibrary(context) : context, file, code, watch)
    if (!isLibrary && (config.command === 'build' || IMPORTS.test(file))) return change
    const urlOf = isLibrary ? asText : devUrl
    return (element, dialect, output) =>
      change(element, { ...dialect, file: (name, target) => dialect.attribute(name, urlOf(target)) }, output)
  }

  const inPage = (
    html: string,
    file: string,
    types: FileTypes,
    watch: (file: string) => void,
  ): Promise<string> =>
    changeHtml({
      code: html,
      id: file,
      elements: ELEMENTS,
      types,
      config,
      change: changer(file, html, watch),
    })

  const inComponent = async (
    hook: Rolldown.TransformPluginContext,
    code: string,
    id: string,
    types: FileTypes,
  ): Promise<Rolldown.TransformResult> => {
    const file = id.split('?')[0]!
    const output = await changeComponent({
      code,
      id: file,
      elements: ELEMENTS,
      types,
      config,
      change: changer(file, code, (video) => hook.addWatchFile(video)),
      parse: parseSync,
      compiler,
      resolveId: async (url) => {
        const target = (await hook.resolve(url, id))?.id.split('?')[0]
        // The other part of this plugin already gave the import a new file. A path to a new
        // file in the code comes from another instance.
        return target && target !== url ? (originOf(target) ?? target) : target
      },
      shorten: (created) => context.cache.shortName(created),
    })
    return output && { code: output.toString(), map: output.generateMap({ hires: 'boundary', source: id }) }
  }

  const videos: Plugin = {
    name: NAME,
    apply: 'build',
    enforce: 'pre',
    configResolved(final) {
      config = withPublicDir(final)
      context = createContext(resolved, config)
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
        if (cached) {
          // Vite does not know that a playlist is a file with a URL.
          const query = /\?.*$/.exec(id)?.[0] ?? ''
          const isUnknown = PLAYLIST_FILE.test(cached) && !/[?&]url\b/.test(query)
          return cached.replaceAll('\\', '/') + (isUnknown ? `?url&${query.slice(1)}` : query)
        }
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
      handler: (html, { filename }) => inPage(html, filename, TYPES, (file) => inHtml.add(file)),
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
      handler(code, id) {
        return inComponent(this, code, id, TYPES)
      },
    },
  }

  /** The streams whose playlists are in the output, with the folder where each playlist is. */
  const streamsOf = (bundle: Rolldown.OutputBundle): { stream: Stream; folder: string }[] =>
    Object.values(bundle).flatMap((file) => {
      const { streams } = context
      if (streams.size === 0 || file.type !== 'asset' || !PLAYLIST_FILE.test(file.fileName)) return []
      const stream = streams.get(streamIn(Buffer.from(file.source).toString()) ?? '')
      return stream ? [{ stream, folder: path.posix.dirname(file.fileName) }] : []
    })

  const output: Plugin = {
    name: `${NAME}:output`,
    apply: 'build',
    enforce: 'post',
    async generateBundle(_, bundle, isWrite) {
      // Somebody who builds without writing files gets all of them in the result.
      for (const { stream, folder } of isWrite ? [] : streamsOf(bundle)) {
        await writeParts(stream, (name, source) => {
          this.emitFile({ type: 'asset', fileName: path.posix.join(folder, name), source })
        })
      }
      if (isServer(this)) return
      stopPrefetching(bundle, config, context.cache.dir)
      if (!this.environment.config.build.copyPublicDir) return
      const files = await publicFiles(config, VIDEO_FILE)
      await Promise.all(
        files.map(async ({ file, name }) => {
          const video = await context.squeezePublic(file)
          // A file with the same name replaces the copy of the original.
          if (video) this.emitFile({ type: 'asset', fileName: name, source: await readFile(video) })
        }),
      )
    },
    /**
     * Playlists name other files next to them, which works with every `base` and on every server. There can
     * be hundreds, so they do not go through the bundle: Vite would keep all of them in the memory, and
     * print a line for each one.
     */
    async writeBundle({ dir }, bundle) {
      for (const { stream, folder } of dir === undefined ? [] : streamsOf(bundle)) {
        await writeStream(stream, path.resolve(dir!, folder))
      }
    },
    closeBundle() {
      context.report.print()
    },
  }

  const dev: Plugin = {
    name: `${NAME}:dev`,
    // Tests of a project also run a server, and nobody looks at their videos.
    apply: (_, { command, mode }) => command === 'serve' && mode !== 'test',
    enforce: 'pre',
    configResolved(final) {
      config = withPublicDir(final)
      context = forDev(createContext(resolved, config))
      compiler = compilerLoader(final.root)
      final.server.fs.allow.push(normalizePath(context.cache.dir))
    },
    configureServer({ watcher }) {
      // A context remembers what it knows about a file.
      watcher.on('change', (file) => {
        if (GIF_FILE.test(file)) context = forDev(createContext(resolved, config))
      })
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html, { filename }) => (HAS_GIF.test(html) ? inPage(html, filename, GIFS, () => {}) : html),
    },
    transform: {
      order: 'pre',
      filter: { id: { include: COMPONENT, exclude: /\/node_modules\// }, code: /<video\b/ },
      handler(code, id) {
        return HAS_GIF.test(code) ? inComponent(this, code, id, GIFS) : undefined
      },
    },
  }

  return [videos, components, output, dev]
}

export default squeezeVideo
