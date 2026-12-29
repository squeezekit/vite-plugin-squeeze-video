import { Messages, count, formatBytes, type ReportLevel } from '@squeezekit/core'
import { ffmpegHint } from '@squeezekit/core/ffmpeg'
import type { Logger } from 'vite'
import { NAME } from './options.ts'
import type { EncodeJob, FileFormat } from './plan.ts'
import type { Choice } from './search.ts'
import type { Quality, Stream } from './stream.ts'

export interface Entry {
  before: number
  after: number
  /** Missing when the video itself did not change. */
  video?: {
    format: FileFormat
    width: number
    height: number
    choice: Choice
    lostSound: boolean
    wasHdr: boolean
    isClear: boolean
  }
}

interface Streamed {
  format: FileFormat
  /** From the largest to the smallest. */
  qualities: Pick<Quality, 'width' | 'height'>[]
  stream: Pick<Stream, 'files' | 'bytes'>
}

export const FORMAT_NAMES: Record<FileFormat, string> = {
  av1: 'AV1',
  h264: 'H.264',
  hevc: 'HEVC',
  vp9: 'VP9',
}

/** Time between two messages about videos that take long. */
const PATIENCE = 10_000

function describe({ video }: Entry): string {
  if (!video) return 'only its index moved to the front'
  const { format, width, height, choice, lostSound, wasHdr, isClear } = video
  return [
    `${FORMAT_NAMES[format]}, ${width}x${height}`,
    choice.score === undefined ? `CRF ${choice.crf}` : `quality ${choice.score.toFixed(1)}`,
    isClear && 'transparent',
    wasHdr && 'normal colors instead of HDR',
    lostSound && 'without its sound',
  ]
    .filter(Boolean)
    .join(', ')
}

/** Collects what happened during a build and prints it once at the end. */
export class Report extends Messages {
  readonly #videos = new Map<string, Entry>()
  /** Videos that would need ffmpeg. */
  readonly #waiting = new Set<string>()
  /** Videos in `public/` that stay as they are, with their size. */
  readonly #kept = new Map<string, number>()
  /** Videos with several qualities, by the name of their playlist. */
  readonly #streams = new Map<string, Streamed & { name: string }>()
  /** When something was printed about videos that take long. */
  #told: number | undefined

  constructor(root: string, logger: Pick<Logger, 'info' | 'warn'>, level: ReportLevel) {
    super(NAME, root, logger, level)
  }

  /** Elements and scripts can use other files for the same video. The best one counts. */
  changed(file: string, entry: Entry): void {
    const name = this.relative(file)
    const known = this.#videos.get(name)
    if (!known || entry.after < known.after) this.#videos.set(name, entry)
  }

  needsFfmpeg(file: string): void {
    // On Windows, the same file can come with `/` and with `\\`.
    this.#waiting.add(this.relative(file))
  }

  kept(file: string, bytes: number): void {
    this.#kept.set(this.relative(file), bytes)
  }

  streamed(file: string, streamed: Streamed): void {
    const name = this.relative(file)
    const { format, stream } = streamed
    this.#streams.set(`${name} ${format} ${stream.bytes}`, { ...streamed, name })
  }

  /** Says that a build still works on something. Quick ones print nothing. */
  progress(file: string, { format, look }: EncodeJob, share: number | undefined): void {
    const now = Date.now()
    this.#told ??= now
    if (this.level === false || now - this.#told < PATIENCE) return
    this.#told = now
    const state =
      share === undefined ? 'looking for the right quality' : `${Math.min(99, Math.floor(share * 100))}%`
    const what = `${FORMAT_NAMES[format]}, ${look.width}x${look.height}`
    this.info(`${this.relative(file)} as ${what}: ${state}`)
  }

  print(): void {
    if (this.#waiting.size > 0) {
      this.warn(
        `ffmpeg is missing, so ${count(this.#waiting.size, 'video')} could not get smaller. ` +
          `Install it with: ${ffmpegHint()}`,
      )
    }
    const entries = [...this.#videos].toSorted(([a], [b]) => (a < b ? -1 : 1))
    const verbose = this.level === 'verbose'
    const known = entries.length + this.#kept.size + this.#streams.size
    if (this.level !== false && known + (verbose ? this.reasons.size : 0) > 0) {
      const lines: string[] = []
      if (entries.length > 0) {
        const sum = (key: 'before' | 'after'): number =>
          entries.reduce((total, [, entry]) => total + entry[key], 0)
        const [before, after] = [sum('before'), sum('after')]
        const { created, cached } = this.counts
        const difference = Math.round((after / before - 1) * 100)
        lines.push(
          `${count(entries.length, 'video')}, ${formatBytes(before)} -> ${formatBytes(after)} ` +
            `(${difference > 0 ? '+' : ''}${difference}%), ${created} files created, ${cached} from cache`,
        )
      } else lines.push('no videos changed')
      if (verbose) {
        for (const [file, entry] of entries) {
          lines.push(
            `  ${file}  ${formatBytes(entry.before)} -> ${formatBytes(entry.after)}, ${describe(entry)}`,
          )
        }
      }
      if (this.#streams.size > 0) {
        const streams = [...this.#streams].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([, one]) => one)
        const sum = (key: 'files' | 'bytes'): number =>
          streams.reduce((total, { stream }) => total + stream[key], 0)
        const videos = count(new Set(streams.map(({ name }) => name)).size, 'video')
        lines.push(
          `  ${videos} with several qualities for HLS: ${sum('files')} more files with ${formatBytes(sum('bytes'))}`,
        )
        if (verbose) {
          for (const { name, format, qualities, stream } of streams) {
            const sizes = qualities.map(({ width, height }) => `${width}x${height}`).join(', ')
            const what = `${stream.files} files with ${formatBytes(stream.bytes)}`
            lines.push(`    ${name}  ${FORMAT_NAMES[format]}, ${sizes}, ${what}`)
          }
        }
      }
      if (this.#kept.size > 0) {
        const bytes = [...this.#kept.values()].reduce((total, size) => total + size, 0)
        lines.push(
          `  ${count(this.#kept.size, 'video')} in public/ with ${formatBytes(bytes)} stay as they are. ` +
            `Import them in your code, or set "public" to "encode"`,
        )
        if (verbose) for (const file of this.#kept.keys()) lines.push(`    ${file}`)
      }
      if (verbose)
        for (const [where, reason] of this.reasons) lines.push(`  skipped ${where.trim()}: ${reason}`)
      this.info(lines.join('\n'))
    }
    this.#videos.clear()
    this.#waiting.clear()
    this.#kept.clear()
    this.#streams.clear()
    this.#told = undefined
    this.clear()
  }
}
