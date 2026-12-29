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
import { ALPHA_VERSION, alphaLayer, isVisible, withAlpha } from './alpha.ts'
import { GIF_FILE, analyze, type Analysis } from './analyze.ts'
import { FORMATS, WEBM_SOUND_ENCODER, encode, isTooSmallForAv1 } from './encode.ts'
import { CUTS, cutMovie } from './fragments.ts'
import { GIF_VERSION } from './gif.ts'
import { cleanMp4, typeOf } from './mp4.ts'
import { NAME, type ResolvedOptions, type Settings, type VideoFormat } from './options.ts'
import {
  cannotPaint,
  lookOf,
  planJob,
  playsEverywhere,
  reasonNotToStream,
  reasonToKeep,
  strangeColors,
  streamSizes,
  type ClearFormat,
  type EncodeJob,
  type FileFormat,
  type Look,
} from './plan.ts'
import { createPoster, type PosterFormat } from './poster.ts'
import { FORMAT_NAMES, Report, type Entry } from './report.ts'
import { chooseQuality, type Choice } from './search.ts'
import { createStream, type Stream } from './stream.ts'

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

/**
 * The first versions that show the page through a VP9 video. Safari plays such a file too, but with a
 * background, so it is not in the list and always gets another one.
 */
const CLEAR_VP9: Support = { chrome: [70], edge: [79], firefox: [53], opera: [57] }

/**
 * What a `<source>` says about a transparent video. Only Safari may take the first one: Chrome plays HEVC
 * too, and most of its versions show it with a background. No other browser plays a QuickTime file that
 * says what it is, or a codec without its details. Safari takes both. It has to come first, because
 * Safari would play the second one without its transparency.
 */
const CLEAR_TYPES: Record<ClearFormat, (sound: boolean) => string> = {
  hevc: (sound) => `video/quicktime; codecs="hvc1${sound ? ', mp4a.40.2' : ''}"`,
  vp9: (sound) => `video/webm; codecs="vp9${sound ? ', opus' : ''}"`,
}

/** Node.js cannot read larger files at once. */
const LARGEST = 2 ** 31 - 1

/** A video that was compressed before loses quality again, so a new file has to be worth it. */
export const WORTH_IT = 0.85
/** A second file for the same video has to be at least this much smaller. */
const SMALLER = 0.9
/** x265 writes nothing for smaller pictures. */
const SMALLEST_HEVC = 16
/** A small version needs this much more pixels in the width of the large one. */
const MUCH_WIDER = 1.4
/**
 * Hardly any connection is slower than this many bits per second. A video that needs less plays at once
 * everywhere, and a stream would only look worse in its first seconds.
 */
const SLOW_CONNECTION = 1e6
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
  /** It starts again at its end. */
  loops: boolean
}

/** One of the qualities of a stream. */
interface Step {
  /** The longer side. */
  size: number
  /** The compression of the next larger one, where the search starts. */
  crf: number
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
  /** The streams that were created, by their folder. Their files are only written after everything else. */
  streams: ReadonlyMap<string, Stream>
  /** The one file for a video that a script loads. Without one, the original stays. */
  squeeze(file: string): Promise<string | undefined>
  /** All files that an element needs, best first. Without any, the original stays. */
  versions(file: string, usage: Usage): Promise<Version[] | undefined>
  /**
   * A video of a GIF for `vite dev`, which takes a second and not a minute. Its quality is not
   * measured.
   */
  draft(file: string): Promise<string | undefined>
  /** The same for a transparent GIF, which needs two videos. Nothing for all others. */
  clearDraft(file: string): Promise<Version[] | undefined>
  /** Whether the page is visible through a video. */
  isTransparent(file: string): Promise<boolean>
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
  const streams = new Map<string, Stream>()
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
  // Safari would show the VP9 file with a background, so it needs its own file or no file changes.
  const clearFormats: readonly ClearFormat[] = isSupported(CLEAR_VP9, target) ? ['vp9'] : ['hevc', 'vp9']
  // Only Safari takes a stream with AV1. Chrome and Edge say that they cannot play it.
  const hasSafari = clearFormats.length > 1
  const streamFormats = formats.filter((format) => format === 'h264' || hasSafari)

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

  /** Why transparent videos stay as they are, when this is only known after a try. */
  const problems = new Map<string, string>()
  let hasToldMissing = false
  /** The encoders for a new file. A transparent video gets all files or none. */
  const encodersFor = (format: FileFormat, sound: EncodeJob['sound']): string[] => {
    if (format === 'av1' || format === 'h264') return [FORMATS[format].encoder]
    const list = clearFormats.map((one) => FORMATS[one].encoder)
    return sound ? [...list, WEBM_SOUND_ENCODER] : list
  }

  const ffmpegFor = async (
    file: string,
    look?: Look,
    encoders: string[] = [],
  ): Promise<Ffmpeg | undefined> => {
    const ffmpeg = await findFfmpeg({ root, chosen: options.ffmpeg })
    const reason = ffmpeg && look && cannotPaint(look, ffmpeg)
    if (reason) {
      keep(file, reason)
      return undefined
    }
    const encoder = ffmpeg && encoders.find((name) => !ffmpeg.encoders.has(name))
    if (!ffmpeg) {
      if (GIF_FILE.test(file)) keep(file, `ffmpeg is missing. Install it with: ${ffmpegHint()}`)
      else report.needsFfmpeg(file)
    } else if (encoder && look?.alpha) {
      const program = `${ffmpeg.file} ${ffmpeg.version}`
      if (!hasToldMissing) {
        report.warn(`${program} has no ${encoder}, so transparent videos stay as they are.`)
      }
      hasToldMissing = true
      problems.set(file, `it is transparent, and ffmpeg has no ${encoder}`)
      return undefined
    } else if (encoder) {
      const name = encoder === FORMATS.av1.encoder ? 'AV1' : 'H.264'
      report.warn(`${ffmpeg.file} ${ffmpeg.version} has no ${encoder}, so there are no new ${name} files.`)
      // With H.264 for all browsers, there can still be a file without AV1.
      const isLast = common === 'av1' || encoder !== FORMATS.av1.encoder
      if (GIF_FILE.test(file) && isLast) keep(file, `ffmpeg has no ${encoder}`)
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

  const analyses = new Map<string, Promise<Analysis | undefined>>()
  const lookAt = async (file: string): Promise<Analysis | undefined> => {
    const first = await remember(file, 'about', GIF_FILE.test(file) ? [GIF_VERSION] : [], async () => {
      const ffmpeg = await ffmpegFor(file)
      return ffmpeg && (() => analyze(ffmpeg, file))
    })
    return (
      first &&
      withAlpha(file, first, (alpha) =>
        remember(file, 'visible', [ALPHA_VERSION, alpha], async () => {
          const ffmpeg = await ffmpegFor(file)
          return ffmpeg && (() => isVisible(ffmpeg, file, alpha))
        }),
      )
    )
  }
  const about = (file: string): Promise<Analysis | undefined> => {
    let known = analyses.get(file)
    if (!known) analyses.set(file, (known = lookAt(file)))
    return known
  }

  const choose = (
    file: string,
    job: EncodeJob,
    seconds: number,
    goal: number,
    start?: number,
  ): Promise<Choice | undefined> =>
    // Another element can use the same video without its sound. The pictures are the same, and the
    // cuts for a stream do not change how they look.
    remember(file, 'quality', [{ ...job, sound: undefined, cuts: undefined }, goal, start], async () => {
      const ffmpeg = await ffmpegFor(file, job.look, encodersFor(job.format, job.sound))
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
    format: FileFormat,
    unheard: boolean,
    maxWidth: number | undefined,
    /** Somebody waits for it in `vite dev`. */
    isDraft = false,
    step?: Step,
  ): Promise<Result | undefined> => {
    const settings = settingsFor(file)
    const analysis = await about(file)
    if (!analysis) return undefined
    const isClear = format === 'hevc' || format === 'vp9'
    const reason = reasonToKeep(analysis, isClear)
    if (reason) {
      // Afterwards, an element tries the usual formats, which would only say that the video is transparent.
      if (isClear) problems.set(file, reason)
      keep(file, problems.get(file) ?? reason)
      return undefined
    }
    const { maxSize, quality, sound } = settings
    const look = lookOf(analysis, step?.size ?? maxSize, maxWidth)
    if (format === 'av1' && isTooSmallForAv1(look)) {
      // Browsers that play AV1 also play H.264.
      return common === 'av1' ? encoded(file, 'h264', unheard, maxWidth, isDraft, step) : undefined
    }
    if (format === 'hevc' && Math.min(look.width, look.height) < SMALLEST_HEVC) {
      problems.set(file, 'it is transparent, and too small for the encoder')
      return undefined
    }
    // Somebody has already done the work. It would only lose quality.
    const isDone = format === 'av1' && analysis.codec === 'av1' && !analysis.hdr
    if (isDone && look.width >= analysis.width) return undefined
    const effort = isDraft ? 'fast' : options.effort
    // All elements and scripts get the same files, also when only one of them can have a stream.
    const cuts = !isClear && !whyNoStream(file, analysis) && { cuts: CUTS }
    const plan = (size: Look): EncodeJob => ({
      ...planJob(analysis, size, format, { effort, sound }, unheard),
      ...cuts,
    })
    const job = plan(look)
    const { seconds } = analysis
    // The large version is a good start for the small one.
    const large = maxWidth && (await choose(file, plan(lookOf(analysis, maxSize)), seconds, quality))
    const choice = isDraft
      ? { crf: FORMATS[format].usual, score: undefined }
      : await choose(file, job, seconds, quality, step?.crf ?? (large ? large.crf : undefined))
    if (!choice) return undefined
    const key = digest(await hash(file), fingerprint([VERSION, job, choice.crf]))
    const extension = format === 'vp9' ? 'webm' : 'mp4'
    const name = `${safeStem(file, 'video')}${step ? `-${step.size}` : maxWidth ? '-small' : ''}.${extension}`
    let variant = await cache.find(key, name)
    if (!variant) {
      const ffmpeg = await ffmpegFor(file, look, encodersFor(format, job.sound))
      if (!ffmpeg) return undefined
      variant = await cache.store(key, name, () =>
        encode(ffmpeg, file, job, choice.crf, (done) =>
          report.progress(file, job, done / Math.max(done, seconds)),
        ),
      )
    }
    const { size } = await stat(file)
    const type = isClear ? CLEAR_TYPES[format](job.sound !== false) : typeOf(await readFile(variant.file))
    return finish(file, variant, type, {
      before: size,
      after: variant.bytes,
      video: {
        format,
        width: look.width,
        height: look.height,
        choice,
        lostSound: analysis.sound !== undefined && job.sound === false,
        wasHdr: analysis.hdr,
        isClear,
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
    const name = FORMAT_NAMES[format]
    report.skipped(report.relative(file), '', `a new ${name} file would not be much smaller`)
    return false
  }
  const forAll = async (file: string, unheard: boolean): Promise<Result | undefined> => {
    const result = await make(file, common, unheard)
    return result && (await isWorthIt(file, result)) ? result : clean(file)
  }

  /**
   * The files for a transparent video, best first. When one of them is not possible, there are none, because
   * another browser would show the wrong one. A build worked before without them, so it never stops here.
   */
  const allClear = (
    file: string,
    unheard: boolean,
    maxWidth?: number,
    isDraft = false,
  ): Promise<Result[] | undefined> =>
    once(file, `clear ${unheard} ${maxWidth} ${isDraft}`, async () => {
      try {
        const list = await Promise.all(
          clearFormats.map((format) => encoded(file, format, unheard, maxWidth, isDraft)),
        )
        const done = list.filter((result) => result !== undefined)
        return done.length === list.length ? done : undefined
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        report.warn(`Cannot change the transparent video ${report.relative(file)}: ${reason}.`)
        problems.set(file, `it is transparent, and new files failed: ${reason}`)
        return undefined
      }
    })

  /** The original of a transparent video, when it is one of the two files that a page needs. */
  const ownClear = async (
    file: string,
    analysis: Analysis,
  ): Promise<{ format: ClearFormat; version: Version } | undefined> => {
    const { maxSize, sound } = settingsFor(file)
    const isTooLarge = maxSize !== false && Math.max(analysis.width, analysis.height) > maxSize
    if (isTooLarge || (sound === false && analysis.sound)) return undefined
    if (/^vp[89]$/.test(analysis.codec) && /\.webm$/i.test(file)) {
      return { format: 'vp9', version: { file: undefined, type: MIME['webm'] } }
    }
    // Safari only plays the usual one of the two names.
    if ((await alphaLayer(file)) !== 'hvc1') return undefined
    const type = CLEAR_TYPES.hevc(analysis.sound?.codec === 'aac')
    return { format: 'hevc', version: { file: (await clean(file))?.file, type } }
  }

  /** What an element needs for a transparent video. */
  const clearVersions = async (
    file: string,
    analysis: Analysis,
    unheard: boolean,
    smallWidth: number | false,
  ): Promise<Version[] | undefined> => {
    const [large, tiny] = await Promise.all([
      allClear(file, unheard),
      smallWidth ? allClear(file, unheard, smallWidth) : undefined,
    ])
    if (!large) return undefined
    const own = await ownClear(file, analysis)
    const list = large.map((result): Version => {
      const { format } = result.entry.video!
      if (own?.format === format && result.bytes >= result.entry.before * WORTH_IT) {
        const reason = `a new ${FORMAT_NAMES[format]} file would not be much smaller`
        report.skipped(report.relative(file), '', reason)
        return own.version
      }
      report.changed(file, result.entry)
      return { file: result.file, type: result.type }
    })
    // With only one of the small ones, Safari would take the wrong file on a phone.
    if (!tiny?.every(({ bytes }, i) => bytes < large[i]!.bytes * SMALLER)) return list
    return [...forLarge(list), ...tiny.map(({ file: name, type }) => ({ file: name, type }))]
  }
  /**
   * Old browsers ignore `media` on videos and take the first file they can play. So the large ones come
   * first, and small screens skip them.
   */
  const forLarge = (list: Version[]): Version[] => {
    const media = `(min-width: ${(options.small as { screen: number }).screen + 1}px)`
    return list.map((version) => ({ ...version, media }))
  }

  /** Why a video has no stream, as far as that is known before it is encoded. */
  const whyNoStream = (file: string, analysis: Analysis): string | undefined => {
    const { streaming, maxSize } = settingsFor(file)
    if (!streaming) return 'nobody asked for it'
    if (streamFormats.length === 0) return 'only Safari plays AV1 in a stream, and build.target has no Safari'
    return reasonNotToStream(analysis, lookOf(analysis, maxSize), streaming)
  }

  /** Creates the smaller qualities of a stream, from the largest to the smallest. */
  const ladder = async (
    file: string,
    analysis: Analysis,
    format: VideoFormat,
    unheard: boolean,
  ): Promise<Result[]> => {
    const first = await make(file, format, unheard)
    if (!first) return []
    const steps = [first]
    let { crf } = first.entry.video!.choice
    for (const size of streamSizes(lookOf(analysis, settingsFor(file).maxSize)).slice(1)) {
      const step = { size, crf }
      const result = await once(file, `${format} ${unheard} step ${size}`, () =>
        encoded(file, format, unheard, undefined, false, step),
      )
      if (!result) break
      crf = result.entry.video!.choice.crf
      if (result.bytes < steps.at(-1)!.bytes * SMALLER) steps.push(result)
    }
    return steps.length > 1 ? steps : []
  }

  /** The playlists for a long video, best first. Browsers without HLS take one of the files after them. */
  const streamsOf = async (file: string, analysis: Analysis, usage: Usage): Promise<Version[]> => {
    const { unheard, loops } = usage
    // The report already says why a video stays as it is.
    if (!settingsFor(file).streaming || reasonToKeep(analysis, true)) return []
    const refuse = (reason: string): Version[] => {
      report.skipped(report.relative(file), 'as a stream', reason)
      return []
    }
    const reason = whyNoStream(file, analysis)
    if (reason) return refuse(reason)
    // Chrome and Edge would show the smallest version again in each round.
    if (loops) return refuse('it plays in a loop')
    const largest = await make(file, streamFormats.at(-1)!, unheard)
    if (!largest) return []
    if ((largest.bytes * 8) / analysis.seconds < SLOW_CONNECTION) {
      return refuse('it needs so little data that it plays at once with any connection')
    }
    try {
      // This fails for videos that cannot be cut, before the other qualities take their time.
      cutMovie(await readFile(largest.file))
      const lists = await Promise.all(
        streamFormats.map(async (format) => {
          const steps = await ladder(file, analysis, format, unheard)
          return steps.length > 0 ? [await streamFrom(file, analysis, steps)] : []
        }),
      )
      const found = lists.flat()
      return found.length > 0 ? found : refuse('its smaller versions need as much data')
    } catch (error) {
      if (options.onError === 'fail' && error instanceof Error && 'plugin' in error) throw error
      const message = error instanceof Error ? error.message : String(error)
      report.warn(`${report.relative(file)} cannot become a stream: ${message}.`)
      return []
    }
  }
  const streamFrom = async (file: string, analysis: Analysis, steps: Result[]): Promise<Version> => {
    const { every } = lookOf(analysis, false)
    const qualities = steps.map(({ file: name, type, entry }) => {
      const { width, height } = entry.video!
      const codecs = /codecs="(.*)"/.exec(type)![1]!
      return { file: name, width, height, rate: analysis.rate / every, codecs }
    })
    // Safari starts with the first one, and the smallest is there soonest.
    const stream = await createStream(qualities.toReversed())
    const { id, playlist, type } = stream
    const variant = await cache.store(id, `${safeStem(file, 'video')}.m3u8`, async () =>
      Buffer.from(playlist),
    )
    created.add(path.normalize(variant.file))
    setOrigin(variant.file, file)
    streams.set(id, stream)
    report.streamed(file, { format: steps[0]!.entry.video!.format, qualities, stream })
    return { file: variant.file, type }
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
    streams,
    async squeeze(file) {
      if (isOwn(file)) return undefined
      if (clearFormats.length === 1) {
        const analysis = await about(file).catch(() => undefined)
        const [only] = (analysis?.transparent && (await clearVersions(file, analysis, false, false))) || []
        if (only) return only.file
      }
      return told(file, await forAll(file, false))?.file
    },
    async versions(file, usage) {
      if (isOwn(file)) return undefined
      const { unheard, small: canBeSmall } = usage
      const { size } = await stat(file)
      const analysis = await once(file, 'about', () => about(file))
      const { small } = options
      const wide =
        analysis && !reasonToKeep(analysis, true) && lookOf(analysis, settingsFor(file).maxSize).width
      const smallWidth = canBeSmall && small && wide && wide >= small.width * MUCH_WIDER && small.width
      if (analysis?.transparent) {
        // This only tells people why they get none.
        await streamsOf(file, analysis, usage)
        const clear = await clearVersions(file, analysis, unheard, smallWidth || false)
        if (clear) return clear
      }

      const type = MIME[path.extname(file).slice(1).toLowerCase()]
      // A new file with normal colors is better than an HDR original, also when it is larger.
      const original = { file: undefined, bytes: analysis?.hdr ? Infinity : size, type, entry: undefined }
      const [playlists, forEveryone, ...first] = await Promise.all([
        analysis ? streamsOf(file, analysis, usage) : [],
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
      // Phones play the stream, and it has small versions too.
      if (smallWidth && !analysis.transparent && playlists.length === 0) {
        const list = await Promise.all(formats.map((format) => make(file, format, unheard, smallWidth)))
        // A phone that plays AV1 would otherwise load the large file.
        const limit = Math.min(...large.map(({ bytes }) => bytes)) * SMALLER
        for (const [i, result] of list.entries()) {
          // Both formats are the same H.264 file when the video is too small for AV1.
          if (tiny.some(({ file: known }) => known === result?.file)) continue
          if (result && result.bytes < (formats[i] === common ? fallback.bytes * SMALLER : limit)) {
            tiny.push(result)
          }
        }
      }
      if (large.length === 1 && !forEveryone && tiny.length + playlists.length === 0) return undefined
      const best = large[0]!
      if (best.entry) report.changed(file, best.entry)
      if (tiny.length === 0) return [...playlists, ...large.map(versionOf)]

      const list = [...forLarge(large.map(versionOf)), ...tiny.map(versionOf)]
      // A very small version is H.264, also when all browsers play AV1.
      const hasCommon = tiny.some(({ entry }) => [common, 'h264'].includes(entry.video!.format))
      return hasCommon ? list : [...list, versionOf(fallback)]
    },
    async draft(file) {
      if (isOwn(file)) return undefined
      return (await once(file, 'draft', () => encoded(file, common, true, undefined, true)))?.file
    },
    async clearDraft(file) {
      const analysis = isOwn(file) ? undefined : await once(file, 'about', () => about(file))
      const list = analysis?.transparent ? await allClear(file, true, undefined, true) : undefined
      return list?.map(({ file: name, type }) => ({ file: name, type }))
    },
    async isTransparent(file) {
      const analysis = isOwn(file) ? undefined : await about(file).catch(() => undefined)
      return analysis?.transparent === true
    },
    whyGif: (file) => gifs.get(file),
    async details(file, withPoster) {
      if (isOwn(file)) return undefined
      const analysis = await once(file, 'about', () => about(file))
      if (!analysis) return undefined
      const { width, height } = lookOf(analysis, settingsFor(file).maxSize)
      const isUnclear = analysis.transparent && reasonToKeep(analysis, true) !== undefined
      if (!withPoster || isUnclear || strangeColors(analysis)) {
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
    const clear = await context.clearDraft(file)
    if (clear) return clear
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
