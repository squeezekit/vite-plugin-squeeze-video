import { OptionChecks, isOn, show } from '@squeezekit/core'
import type { FilterPattern } from 'vite'

export type VideoFormat = 'av1' | 'h264'
export type Effort = 'fast' | 'balanced' | 'best'

/** Settings for some videos. */
export interface VideoSettings {
  /**
   * How close a new video has to look to the original, from 1 to 100. This is a VMAF score, which
   * is made for videos. At `94`, people see no difference in normal use. The plugin looks for the
   * smallest file with this score.
   * @default 94
   */
  quality?: number
  /**
   * The most pixels on the longer side. Larger videos get smaller, and smaller ones stay.
   * @default false
   */
  maxSize?: number | false
  /**
   * What happens to the sound.
   * - `'auto'` removes it when nobody can hear it: when the sound track is silent, and in videos with
   *   `autoplay` and `muted` that no script can reach.
   * - `true` always keeps it, and `false` always removes it.
   * @default 'auto'
   */
  sound?: 'auto' | boolean
  /**
   * Lets browsers change between several qualities of a long video while it plays, so that it also starts
   * soon with a slow connection. This uses HLS. It creates many files, and building takes longer.
   * @default false
   */
  streaming?: StreamingOptions | boolean
}

/** Several qualities of long videos. */
export interface StreamingOptions {
  /**
   * Shorter videos stay single files.
   * @default 30
   */
  minSeconds?: number
}

/** A smaller version for small screens. */
export interface SmallOptions {
  /**
   * How many pixels wide the small version is.
   * @default 1280
   */
  width?: number
  /**
   * Screens up to this width in CSS pixels get it.
   * @default 640
   */
  screen?: number
}

export interface VideoOptions extends VideoSettings {
  /**
   * The formats of new files, best first. `'auto'` uses AV1, and H.264 for browsers and devices
   * that cannot play it. A video that a script loads is only one file, in a format that all
   * browsers of `build.target` play. Transparent videos become HEVC for Safari and VP9 for others.
   * @default 'auto'
   */
  formats?: 'auto' | VideoFormat[]
  /** Other settings for some videos, by a glob such as `'**\/intro.mp4'`. The first one that matches is used. */
  videos?: Record<string, VideoSettings>
  /**
   * How long the encoders try to make a file smaller.
   * @default 'balanced'
   */
  effort?: Effort
  /**
   * A smaller version for phones, for videos that are at least 1.4 times as wide.
   * @default { width: 1280, screen: 640 }
   */
  small?: SmallOptions | boolean
  /**
   * Shows the first picture until the video plays, for videos without a `poster`.
   * @default true
   */
  poster?: boolean
  /**
   * Adds missing `width` and `height`, so that the page does not move while videos load.
   * @default true
   */
  dimensions?: boolean
  /**
   * Videos in `public/`, which scripts load by their name.
   * - `'clean'` moves the index of MP4 files to the front. The video stays exactly the same.
   * - `'encode'` puts H.264 into MP4 files, and keeps their name.
   * - `false` leaves them as they are.
   * @default 'clean'
   */
  public?: 'clean' | 'encode' | false
  /**
   * The path of ffmpeg.
   * @default the one from a package of the project, or from the system
   */
  ffmpeg?: string
  /** Only change videos that match. */
  include?: FilterPattern
  /** Never change videos that match. */
  exclude?: FilterPattern
  /**
   * Where finished videos are kept.
   * @default 'node_modules/.cache/squeezekit/video'
   */
  cacheDir?: string
  /**
   * How many videos are created at the same time. One already uses most of the processor.
   * @default 2 with at least 8 processor cores, otherwise 1
   */
  concurrency?: number
  /**
   * What to do when a video cannot be read: stop the build, or print a warning and keep the file.
   * @default 'fail'
   */
  onError?: 'fail' | 'warn'
  /**
   * What to print after a build. Long videos also show how far they are, except with `false`.
   * @default 'summary'
   */
  report?: 'summary' | 'verbose' | false
}

export interface Settings extends Required<Omit<VideoSettings, 'streaming'>> {
  streaming: Required<StreamingOptions> | false
}

export interface ResolvedOptions extends Settings {
  formats: 'auto' | VideoFormat[]
  videos: { pattern: string; settings: Settings }[]
  effort: Effort
  small: Required<SmallOptions> | false
  poster: boolean
  dimensions: boolean
  public: 'clean' | 'encode' | false
  ffmpeg: string | undefined
  include: FilterPattern
  exclude: FilterPattern
  cacheDir: string | undefined
  concurrency: number | undefined
  onError: 'fail' | 'warn'
  report: 'summary' | 'verbose' | false
  disabled: boolean
}

export const NAME = '@squeezekit/vite-plugin-squeeze-video'
const ENV = 'SQUEEZEKIT_VIDEO_'

const SETTING_NAMES = ['quality', 'maxSize', 'sound', 'streaming'] as const
/** The names of all options. */
export const OPTION_NAMES: readonly string[] = [
  'formats',
  ...SETTING_NAMES,
  'videos',
  'effort',
  'small',
  'poster',
  'dimensions',
  'public',
  'ffmpeg',
  'include',
  'exclude',
  'cacheDir',
  'concurrency',
  'onError',
  'report',
]

const DEFAULTS: Settings = { quality: 94, maxSize: false, sound: 'auto', streaming: false }
const STREAMING: Required<StreamingOptions> = { minSeconds: 30 }
const SMALL: Required<SmallOptions> = { width: 1280, screen: 640 }

const check: OptionChecks = new OptionChecks(NAME)

function settingsOf(input: VideoSettings, base: Settings, label = ''): Settings {
  const { quality = base.quality, maxSize = base.maxSize, sound = base.sound } = input
  if (!(typeof quality === 'number' && quality >= 1 && quality <= 100)) {
    throw check.error(`"quality"${label} must be a number from 1 to 100, got ${show(quality)}.`)
  }
  if (maxSize !== false && !(Number.isInteger(maxSize) && maxSize >= 16)) {
    throw check.error(
      `"maxSize"${label} must be false or a whole number of at least 16, got ${show(maxSize)}.`,
    )
  }
  check.oneOf(sound, ['auto', true, false], `"sound"${label}`)
  const streaming = input.streaming === undefined ? base.streaming : streamingOf(input.streaming, label)
  return { quality, maxSize, sound, streaming }
}

function streamingOf(input: StreamingOptions | boolean, label: string): Required<StreamingOptions> | false {
  if (typeof input === 'boolean') return input && STREAMING
  check.object(input, `"streaming"${label}`)
  check.keys(input, ['minSeconds'], `option in "streaming"${label}`)
  const { minSeconds = STREAMING.minSeconds } = input
  if (!(typeof minSeconds === 'number' && minSeconds >= 0 && minSeconds < Infinity)) {
    throw check.error(
      `"minSeconds" of "streaming"${label} must be a number of at least 0, got ${show(minSeconds)}.`,
    )
  }
  return { minSeconds }
}

function smallOf(input: SmallOptions | boolean): Required<SmallOptions> | false {
  if (typeof input === 'boolean') return input && SMALL
  check.object(input, '"small"')
  check.keys(input, ['width', 'screen'], 'option in "small"')
  const { width = SMALL.width, screen = SMALL.screen } = input
  return {
    width: check.positiveInteger(width, '"width" of "small"'),
    screen: check.positiveInteger(screen, '"screen" of "small"'),
  }
}

export function resolveOptions(
  input: VideoOptions = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedOptions {
  check.object(input)
  check.keys(input, OPTION_NAMES)
  const { formats = 'auto', effort = 'balanced', onError = 'fail', report = 'summary' } = input
  if (formats !== 'auto') {
    if (!Array.isArray(formats) || formats.length === 0) {
      throw check.error(`"formats" must be "auto" or a list of formats, got ${show(formats)}.`)
    }
    for (const format of formats) check.oneOf(format, ['av1', 'h264'], '"formats"')
  }
  const settings = settingsOf(input, DEFAULTS)

  const videos: ResolvedOptions['videos'] = []
  if (input.videos !== undefined) {
    check.object(input.videos, '"videos"')
    for (const [pattern, own] of Object.entries(input.videos)) {
      check.object(own, `"videos" → "${pattern}"`)
      check.keys(own, SETTING_NAMES, `option for the videos "${pattern}"`)
      videos.push({ pattern, settings: settingsOf(own, settings, ` of "${pattern}"`) })
    }
  }

  const { poster = true, dimensions = true } = input
  check.flag(poster, '"poster"')
  check.flag(dimensions, '"dimensions"')
  const files = input.public ?? 'clean'
  check.oneOf(files, ['clean', 'encode', false], '"public"')
  check.oneOf(effort, ['fast', 'balanced', 'best'], '"effort"')
  check.oneOf(onError, ['fail', 'warn'], '"onError"')
  check.oneOf(report, ['summary', 'verbose', false], '"report"')
  if (input.concurrency !== undefined) check.positiveInteger(input.concurrency, '"concurrency"')
  for (const name of ['cacheDir', 'ffmpeg'] as const) {
    const value = input[name]
    if (value !== undefined && typeof value !== 'string') {
      throw check.error(`"${name}" must be a path, got ${show(value)}.`)
    }
  }
  const concurrency = env[`${ENV}CONCURRENCY`]
  return {
    formats,
    ...settings,
    videos,
    effort,
    small: smallOf(input.small ?? true),
    poster,
    dimensions,
    public: files,
    ffmpeg: input.ffmpeg,
    include: input.include ?? null,
    exclude: input.exclude ?? null,
    cacheDir: env[`${ENV}CACHE_DIR`] || input.cacheDir,
    concurrency: concurrency
      ? check.positiveInteger(Number(concurrency), `${ENV}CONCURRENCY`)
      : input.concurrency,
    onError,
    report,
    disabled: isOn(env[`${ENV}DISABLE`]),
  }
}
