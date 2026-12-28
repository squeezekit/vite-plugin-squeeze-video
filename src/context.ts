import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import {
  Cache,
  defaultCacheDir,
  digest,
  fingerprint,
  isInlined,
  isSupported,
  safeStem,
  setOrigin,
  type Support,
  type Variant,
} from '@squeezekit/core'
import { ffmpegHint, findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import { TEXTURE_TOOLS } from '@squeezekit/core/textures'
import { createFilter, type ResolvedConfig } from 'vite'
import { GIF_FILE, analyze, type Analysis } from './analyze.ts'
import { FORMATS, encode } from './encode.ts'
import { GIF_VERSION } from './gif.ts'
import { cleanMp4, typeOf } from './mp4.ts'
import { NAME, type ResolvedOptions, type Settings, type VideoFormat } from './options.ts'
import {
  cannotPaint,
  lookOf,
  planJob,
  playsEverywhere,
  reasonToKeep,
  strangeColors,
  type EncodeJob,
  type Look,
} from './plan.ts'
import { createPoster, type PosterFormat } from './poster.ts'
import { Report, type Entry } from './report.ts'
import { chooseQuality, type Choice } from './search.ts'

/** Raise this when the same options give other videos than before. For HDR colors, there is `HDR_VERSION`. */
const VERSION = 1

/** The files that this plugin can read. */
export const VIDEO_FILE: RegExp = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv)$/i
/** Files with an index that can move to the front. */
const MP4_FILE = /\.(?:mp4|m4v|mov)$/i

/**
 * The first versions that play AV1 on every device. Safari only does with a chip for it, so it
 * is not in the list, and always gets another file too.
 * @see https://caniuse.com/av1
 */
const AV1: Support = { chrome: [70], edge: [121], firefox: [67], opera: [57] }
/** @see https://caniuse.com/avif */
const AVIF: Support = {
  chrome: [85],
  edge: [121],
  firefox: [93],
  safari: [16, 4],
  ios: [16, 4],
  opera: [71],
}

/** Node.js cannot read larger files at once. */
const LARGEST = 2 ** 31 - 1

/** A video that was compressed before loses quality again, so a new file has to be worth it. */
export const WORTH_IT = 0.85
/** A second file for the same video has to be at least this much smaller. */
const SMALLER = 0.9
/** Safari says that it plays smaller AV1 files too. Then its decoder fails, and it tries no other file. */
const SMALLEST_AV1 = 64
/** A small version needs this much more pixels in the width of the large one. */
const MUCH_WIDER = 1.4
/** The longer side of a poster. It is only there until the video plays. */
const POSTER_SIZE = 1920

/** Types of originals. Chrome does not load QuickTime files when they say what they are, but plays them. */
const MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
}

/**
 * Files that this plugin created. Somebody can use the plugin twice in one config, and an
 * instance must not change what another one made.
 */
const created = new Set<string>()

/** One file for a `<source>`. Without a path, it is the original. */
export interface Version {
  file: string | undefined
  type: string | undefined
  media?: string
}

/** What an element says about how it uses a video. */
export interface Usage {
  /** Nobody can hear the sound. */
  unheard: boolean
  /** The element can get a smaller version for small screens. */
  small: boolean
}

export interface Details {
  width: number
  height: number
  /** An image of the first picture. */
  poster: string | undefined
}

interface Result {
  file: string
  bytes: number
  type: string
  entry: Entry
}

/** Everything that the steps of one build share. */
export interface Context {
  config: ResolvedConfig
  options: ResolvedOptions
  report: Report
  cache: Cache
  /** The one file for a video that a script loads. Without one, the original stays. */
  squeeze(file: string): Promise<string | undefined>
  /** All files that an element needs, best first. Without any, the original stays. */
  versions(file: string, usage: Usage): Promise<Version[] | undefined>
  /**
   * A video of a GIF for `vite dev`, which takes a second and not a minute. Its quality is not
   * measured.
   */
  draft(file: string): Promise<string | undefined>
  /** Why a GIF did not become a video. This is only known after one of the methods above. */
  whyGif(file: string): string | undefined
  /** What else an element needs. Nothing without ffmpeg. */
  details(file: string, withPoster: boolean): Promise<Details | undefined>
  /** A file for `public/`, where the name has to stay the same. */
  squeezePublic(file: string): Promise<string | undefined>
  /** Whether Vite puts a video into the page or script that uses it. */
  inlines(file: string): Promise<boolean>
}

/** A hash of a file that can be larger than the memory. */
async function hashOf(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export function createContext(options: ResolvedOptions, config: ResolvedConfig): Context {
  const { root } = config
  const dir = options.cacheDir ? path.resolve(root, options.cacheDir) : defaultCacheDir(config, 'video')
  const concurrency = options.concurrency ?? (availableParallelism() >= 8 ? 2 : 1)
  const cache = new Cache({ dir, concurrency })
  const report = new Report(root, config.logger, options.report)

  // A server has its own target, and would create other markup.
  const { target } = config.environments?.['client']?.build ?? config.build
  const av1Everywhere = isSupported(AV1, target)
  const posterFormat: PosterFormat = isSupported(AVIF, target) ? 'avif' : 'webp'
  const formats: readonly VideoFormat[] = options.formats === 'auto' ? ['av1', 'h264'] : options.formats
  // The best format that all browsers play. Somebody who only wants AV1 gets it everywhere.
  const common = formats.find((format) => format === 'h264' || av1Everywhere) ?? formats[0]!
  const better = formats.slice(0, formats.indexOf(common))

  const accepts = createFilter(options.include, options.exclude, { resolve: root })
  const special = options.videos.map(({ pattern, settings }) => ({
    matches: createFilter(pattern, null, { resolve: root }),
    settings,
  }))
  const settingsFor = (file: string): Settings =>
    special.find(({ matches }) => matches(file))?.settings ?? options

  const hashes = new Map<string, Promise<string>>()
  const hash = (file: string): Promise<string> => {
    let known = hashes.get(file)
    if (!known) hashes.set(file, (known = hashOf(file)))
    return known
  }

  /** Why GIFs cannot become videos. No browser plays them in a `<video>`, so people have to know. */
  const gifs = new Map<string, string>()
  const keep = (file: string, reason: string): void => {
    report.skipped(report.relative(file), '', reason)
    if (GIF_FILE.test(file)) gifs.set(file, reason)
  }

  const ffmpegFor = async (file: string, look?: Look, encoder?: string): Promise<Ffmpeg | undefined> => {
    const ffmpeg = await findFfmpeg({ root, chosen: options.ffmpeg })
    const reason = ffmpeg && look && cannotPaint(look, ffmpeg)
    if (reason) {
      keep(file, reason)
      return undefined
    }
    if (!ffmpeg) {
      if (GIF_FILE.test(file)) keep(file, `ffmpeg is missing. Install it with: ${ffmpegHint()}`)
      else report.needsFfmpeg(file)
    } else if (encoder && !ffmpeg.encoders.has(encoder)) {
      const name = encoder === FORMATS.av1.encoder ? 'AV1' : 'H.264'
      report.warn(`${ffmpeg.file} ${ffmpeg.version} has no ${encoder}, so there are no new ${name} files.`)
      if (GIF_FILE.test(file) && encoder === FORMATS[common].encoder) keep(file, `ffmpeg has no ${encoder}`)
      return undefined
    }
    return ffmpeg
  }

  /** Remembers something about a file, so that a build with the cache needs no ffmpeg. */
  const remember = async <T>(
    file: string,
    name: string,
    parts: unknown[],
    find: () => Promise<(() => Promise<T>) | undefined>,
  ): Promise<T | undefined> => {
    const key = digest(await hash(file), fingerprint([name, VERSION, ...parts]))
    let known = await cache.find(key, `${name}.json`)
    if (!known) {
      const create = await find()
      if (!create) return undefined
      known = await cache.store(key, `${name}.json`, async () => Buffer.from(JSON.stringify(await create())))
    }
    return JSON.parse(await readFile(known.file, 'utf8')) as T
  }

  const about = (file: string): Promise<Analysis | undefined> =>
    remember(file, 'about', GIF_FILE.test(file) ? [GIF_VERSION] : [], async () => {
      const ffmpeg = await ffmpegFor(file)
      return ffmpeg && (() => analyze(ffmpeg, file))
    })

  const choose = (
    file: string,
    job: EncodeJob,
    seconds: number,
    goal: number,
    start?: number,
  ): Promise<Choice | undefined> =>
    // Another element can use the same video without its sound. The pictures are the same.
    remember(file, 'quality', [{ ...job, sound: undefined }, goal, start], async () => {
      const ffmpeg = await ffmpegFor(file, job.look, FORMATS[job.format].encoder)
      return (
        ffmpeg &&
        (() => {
          report.progress(file, job, undefined)
          return chooseQuality(ffmpeg, file, job, seconds, goal, start)
        })
      )
    })

  const finish = (file: string, variant: Variant, type: string, entry: Entry): Result => {
    created.add(path.normalize(variant.file))
    setOrigin(variant.file, file)
    report.variant(variant.file, variant.cached)
    return { file: variant.file, bytes: variant.bytes, type, entry }
  }

  /** Creates a file in one format, or returns nothing when that is not possible. */
  const encoded = async (
    file: string,
    format: VideoFormat,
    unheard: boolean,
    maxWidth: number | undefined,
    /** Somebody waits for it in `vite dev`. */
    isDraft = false,
  ): Promise<Result | undefined> => {
    const settings = settingsFor(file)
    const analysis = await about(file)
    if (!analysis) return undefined
    const reason = reasonToKeep(analysis)
    if (reason) {
      keep(file, reason)
      return undefined
    }
    const { maxSize, quality, sound } = settings
    const look = lookOf(analysis, maxSize, maxWidth)
    if (format === 'av1' && common !== 'av1' && Math.min(look.width, look.height) < SMALLEST_AV1) {
      return undefined
    }
    // Somebody has already done the work. It would only lose quality.
    const isDone = format === 'av1' && analysis.codec === 'av1' && !analysis.hdr
    if (isDone && look.width >= analysis.width) return undefined
    const effort = isDraft ? 'fast' : options.effort
    const plan = (size: Look): EncodeJob => planJob(analysis, size, format, { effort, sound }, unheard)
    const job = plan(look)
    const { seconds } = analysis
    // The large version is a good start for the small one.
    const large = maxWidth && (await choose(file, plan(lookOf(analysis, maxSize)), seconds, quality))
    const choice = isDraft
      ? { crf: FORMATS[format].usual, score: undefined }
      : await choose(file, job, seconds, quality, large ? large.crf : undefined)
    if (!choice) return undefined
    const key = digest(await hash(file), fingerprint([VERSION, job, choice.crf]))
    const name = `${safeStem(file, 'video')}${maxWidth ? '-small' : ''}.mp4`
    let variant = await cache.find(key, name)
    if (!variant) {
      const ffmpeg = await ffmpegFor(file, look, FORMATS[format].encoder)
      if (!ffmpeg) return undefined
      variant = await cache.store(key, name, () =>
        encode(ffmpeg, file, job, choice.crf, (done) =>
          report.progress(file, job, done / Math.max(done, seconds)),
        ),
      )
    }
    const { size } = await stat(file)
    return finish(file, variant, typeOf(await readFile(variant.file)), {
      before: size,
      after: variant.bytes,
      video: {
        format,
        width: look.width,
        height: look.height,
        choice,
        lostSound: analysis.sound !== undefined && job.sound === false,
        wasHdr: analysis.hdr,
      },
    })
  }

  /** Only moves the index to the front. This needs no ffmpeg. */
  const cleaned = async (file: string): Promise<Result | undefined> => {
    if (!MP4_FILE.test(file) || (await stat(file)).size > LARGEST) return undefined
    const content = await readFile(file)
    const clean = cleanMp4(content)
    if (!clean) return undefined
    const key = digest(await hash(file), fingerprint(['clean', VERSION]))
    const name = `${safeStem(file, 'video')}${path.extname(file).toLowerCase()}`
    const variant = await cache.store(key, name, async () => clean)
    return finish(file, variant, MIME[path.extname(file).slice(1).toLowerCase()] ?? '', {
      before: content.length,
      after: variant.bytes,
    })
  }

  const results = new Map<string, Promise<unknown>>()
  /** Does each task only once, and applies the `onError` option. */
  const once = <T>(file: string, task: string, work: () => Promise<T>): Promise<T | undefined> => {
    const id = `${task} ${file}`
    let result = results.get(id) as Promise<T | undefined> | undefined
    if (!result) {
      result = work().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error)
        const message = `Cannot change the video ${report.relative(file)}: ${reason}.`
        if (GIF_FILE.test(file)) gifs.set(file, reason)
        if (options.onError === 'fail') {
          throw Object.assign(new Error(message, { cause: error }), { id: file, plugin: NAME })
        }
        report.warn(message)
        return undefined
      })
      results.set(id, result)
    }
    return result
  }
  const make = (
    file: string,
    format: VideoFormat,
    unheard = false,
    maxWidth?: number,
  ): Promise<Result | undefined> =>
    once(file, `${format} ${unheard} ${maxWidth}`, () => encoded(file, format, unheard, maxWidth))
  const clean = (file: string): Promise<Result | undefined> => once(file, 'clean', () => cleaned(file))

  /** Whether a new file for all browsers is better than the original. */
  const isWorthIt = async (file: string, result: Result): Promise<boolean> => {
    const analysis = (await about(file))!
    const { maxSize, sound } = settingsFor(file)
    const hasToChange =
      // The original has other colors on each screen, and is too dark or too pale on many of them.
      analysis.hdr ||
      (sound === false && analysis.sound !== undefined) ||
      (maxSize !== false && Math.max(analysis.width, analysis.height) > maxSize) ||
      !(playsEverywhere(analysis, file) || (av1Everywhere && analysis.codec === 'av1'))
    if (hasToChange || result.bytes < result.entry.before * WORTH_IT) return true
    const { format } = result.entry.video!
    const name = format === 'av1' ? 'AV1' : 'H.264'
    report.skipped(report.relative(file), '', `a new ${name} file would not be much smaller`)
    return false
  }
  const forAll = async (file: string, unheard: boolean): Promise<Result | undefined> => {
    const result = await make(file, common, unheard)
    return result && (await isWorthIt(file, result)) ? result : clean(file)
  }

  const isOwn = (file: string): boolean => created.has(path.normalize(file)) || !accepts(file)
  const told = (file: string, result: Result | undefined): Result | undefined => {
    if (result) report.changed(file, result.entry)
    return result
  }

  return {
    config,
    options,
    report,
    cache,
    async squeeze(file) {
      if (isOwn(file)) return undefined
      return told(file, await forAll(file, false))?.file
    },
    async versions(file, { unheard, small: canBeSmall }) {
      if (isOwn(file)) return undefined
      const { size } = await stat(file)
      const analysis = await once(file, 'about', () => about(file))
      const { small } = options
      const wide = analysis && !reasonToKeep(analysis) && lookOf(analysis, settingsFor(file).maxSize).width
      const smallWidth = canBeSmall && small && wide && wide >= small.width * MUCH_WIDER && small.width

      const type = MIME[path.extname(file).slice(1).toLowerCase()]
      // A new file with normal colors is better than an HDR original, also when it is larger.
      const original = { file: undefined, bytes: analysis?.hdr ? Infinity : size, type, entry: undefined }
      const [forEveryone, ...first] = await Promise.all([
        forAll(file, unheard),
        ...better.map((format) => make(file, format, unheard)),
      ])
      // The original of a GIF would show nothing.
      if (GIF_FILE.test(file) && !forEveryone) return undefined
      const fallback = forEveryone ?? original
      // A format that only some browsers play has to be smaller than the one for all.
      const large = [
        ...first.filter((result) => result && result.bytes < fallback.bytes * SMALLER),
        fallback,
      ].filter((result) => result !== undefined)
      if (analysis?.codec === 'av1' && !analysis.hdr && forEveryone && size < forEveryone.bytes) {
        const own = await clean(file)
        const isMp4 = MP4_FILE.test(file) && size <= LARGEST
        const av1 = isMp4 ? typeOf(await readFile(file)) : `${type}; codecs="av01.0.08M.08"`
        large.unshift({ ...(own ?? original), type: av1 })
      }
      const versionOf = (result: { file: string | undefined; type: string | undefined }): Version => ({
        file: result.file,
        type: result.type || undefined,
      })

      const tiny: Result[] = []
      if (smallWidth) {
        const list = await Promise.all(formats.map((format) => make(file, format, unheard, smallWidth)))
        // A phone that plays AV1 would otherwise load the large file.
        const limit = Math.min(...large.map(({ bytes }) => bytes)) * SMALLER
        for (const [i, result] of list.entries()) {
          if (result && result.bytes < (formats[i] === common ? fallback.bytes * SMALLER : limit)) {
            tiny.push(result)
          }
        }
      }
      if (large.length === 1 && !forEveryone && tiny.length === 0) return undefined
      const best = large[0]!
      if (best.entry) report.changed(file, best.entry)
      if (tiny.length === 0) return large.map(versionOf)

      // Old browsers ignore `media` on videos and take the first file they can play. So the
      // large ones come first, and small screens skip them.
      const media = `(min-width: ${(small as { screen: number }).screen + 1}px)`
      const list = [...large.map((result) => ({ ...versionOf(result), media })), ...tiny.map(versionOf)]
      const hasCommon = tiny.some(({ entry }) => entry.video!.format === common)
      return hasCommon ? list : [...list, versionOf(fallback)]
    },
    async draft(file) {
      if (isOwn(file)) return undefined
      return (await once(file, 'draft', () => encoded(file, common, true, undefined, true)))?.file
    },
    whyGif: (file) => gifs.get(file),
    async details(file, withPoster) {
      if (isOwn(file)) return undefined
      const analysis = await once(file, 'about', () => about(file))
      if (!analysis) return undefined
      const { width, height } = lookOf(analysis, settingsFor(file).maxSize)
      if (!withPoster || analysis.transparent || strangeColors(analysis)) {
        return { width, height, poster: undefined }
      }
      const poster = await once(file, 'poster', async () => {
        const look = lookOf(analysis, Math.min(POSTER_SIZE, settingsFor(file).maxSize || POSTER_SIZE))
        const key = digest(
          await hash(file),
          fingerprint(['poster', VERSION, TEXTURE_TOOLS, look, posterFormat]),
        )
        const name = `${safeStem(file, 'video')}.${posterFormat}`
        const known = await cache.find(key, name)
        const ffmpeg = known ?? (await ffmpegFor(file, look))
        if (!ffmpeg) return undefined
        const variant =
          known ??
          (await cache.store(key, name, () => createPoster(ffmpeg as Ffmpeg, file, look, posterFormat)))
        created.add(path.normalize(variant.file))
        report.variant(variant.file, variant.cached)
        return variant.file
      })
      return { width, height, poster }
    },
    async squeezePublic(file) {
      if (options.public === false || isOwn(file)) return undefined
      // The name says that it is an MP4 file, so it has to be one.
      const encodes = options.public === 'encode' && /\.(?:mp4|m4v)$/i.test(file)
      const result = encodes ? await make(file, 'h264') : undefined
      const best = result && (await isWorthIt(file, result)) ? result : await clean(file)
      if (!best && !encodes) report.kept(file, (await stat(file)).size)
      return told(file, best)?.file
    },
    inlines: (file) => isInlined(config, file),
  }
}

/**
 * In `vite dev`, only GIFs in elements change, because no browser plays them. They get one quick
 * file, and nothing else about the element is different.
 */
export const forDev = (context: Context): Context => ({
  ...context,
  options: { ...context.options, poster: false, dimensions: false },
  squeeze: (file) => context.draft(file),
  async versions(file) {
    const draft = await context.draft(file)
    return draft === undefined ? undefined : [{ file: draft, type: undefined }]
  },
})

/** The script of a library contains its files, so a GIF becomes one video, and gets no poster. */
export const forLibrary = (context: Context): Context => ({
  ...context,
  options: { ...context.options, poster: false },
  async versions(file) {
    const video = await context.squeeze(file)
    return video === undefined ? undefined : [{ file: video, type: undefined }]
  },
})
