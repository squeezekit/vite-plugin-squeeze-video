import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { onBoth } from './alpha.ts'
import {
  FORMATS,
  NUMBERED,
  decodeClear,
  encodeClear,
  paceOf,
  partsOf,
  videoArguments,
  withFilters,
  withFolder,
  withTemporary,
  type Part,
} from './encode.ts'
import type { Pictures } from './gif.ts'
import type { EncodeJob, FileFormat } from './plan.ts'

/** A quality for the encoder, and how similar the result looks. */
export interface Choice {
  crf: number
  /** The VMAF score, when ffmpeg can measure it. */
  score: number | undefined
}

/** Short videos are measured as a whole. */
const SHORT = 6
const PARTS = 4
const PART_SECONDS = 1.5
/** A score that is so little above the goal is good enough. */
const CLOSE = 0.4
const MOST_TRIALS = 4
/** Above this height, VMAF needs a model for large screens. */
const LARGE = 1440

/** The same for GIFs, in pictures. */
const SHORT_GIF = 100
const PART_PICTURES = 25

/** The parts of a video that are measured. They are spread over its whole length. */
export function samples(seconds: number, gif?: Pictures): Part[] {
  if (gif) {
    const { count } = gif
    if (count <= SHORT_GIF) return [{ start: 0, length: count }]
    return Array.from({ length: PARTS }, (_, i) => ({
      start: Math.round(((i + 0.5) / PARTS) * count - PART_PICTURES / 2),
      length: PART_PICTURES,
    }))
  }
  if (seconds <= SHORT) return [{ start: 0, length: SHORT + 1 }]
  return Array.from({ length: PARTS }, (_, i) => ({
    start: ((i + 0.5) / PARTS) * seconds - PART_SECONDS / 2,
    length: PART_SECONDS,
  }))
}

/** The numbers for `-crf` go up to 63 for these, and only to 51 for the others. */
const isFine = (format: FileFormat): boolean => format === 'av1' || format === 'vp9'

/** With a lower goal, stronger compression makes sense. With a higher one, less. */
export function rangeFor({ format }: EncodeJob, goal: number): { best: number; careful: number } {
  const { best, careful } = FORMATS[format].range
  const steps = (94 - goal) * (isFine(format) ? 1.5 : 0.8)
  const lowest = Math.max(1, Math.round(best + Math.min(0, steps) * 1.5))
  const highest = isFine(format) ? 60 : 40
  return { best: lowest, careful: Math.min(highest, Math.max(lowest, Math.round(careful + steps))) }
}

/** How much the score usually falls with each step. Only the first guess depends on it. */
const STEP: Record<FileFormat, number> = { av1: 0.25, h264: 0.6, hevc: 0.5, vp9: 0.25 }

export interface Search {
  best: number
  careful: number
  /** Where to start. */
  start: number
  /** How much the score usually falls with each step. */
  step: number
}

/**
 * Finds the strongest compression that reaches the goal. `measure` returns the score for a
 * number, and higher numbers have lower scores.
 */
export async function searchQuality(
  { best, careful, start, step }: Search,
  goal: number,
  measure: (crf: number) => Promise<number>,
): Promise<Choice> {
  let good: { crf: number; score: number } | undefined
  let bad: { crf: number; score: number } | undefined
  const limit = (crf: number): number => Math.min(careful, Math.max(best, crf))
  let next = limit(start)
  for (let trial = 0; trial < MOST_TRIALS; trial++) {
    const score = await measure(next)
    if (score >= goal) good = { crf: next, score }
    else bad = { crf: next, score }
    if (good && (good.score <= goal + CLOSE || good.crf === careful)) break
    if (!good && bad!.crf === best) break
    if (good && bad && bad.crf - good.crf <= 1) break
    if (good && bad) {
      const share = (good.score - goal) / (good.score - bad.score)
      const guess = Math.floor(good.crf + share * (bad.crf - good.crf))
      next = Math.min(bad.crf - 1, Math.max(good.crf + 1, guess))
    } else {
      // One step more each time, because a guess that is only just too weak costs another trial.
      const guess = next + Math.floor((score - goal) / step)
      next = good ? limit(Math.max(next + 1, guess)) : limit(Math.min(next - 1, guess - trial))
    }
  }
  // Without a good one, the best quality is as close as it gets.
  return good ?? { crf: best, score: bad?.crf === best ? bad.score : await measure(best) }
}

/** With 32 pixels or less on one side, VMAF 3.2 gives another score each time, and sometimes crashes. */
const MEASURABLE = 34

/** Encodes some parts of a video with several qualities, and compares them with the original. */
export async function chooseQuality(
  ffmpeg: Ffmpeg,
  file: string,
  job: EncodeJob,
  seconds: number,
  goal: number,
  /** What another size of the same video needs. */
  start?: number,
): Promise<Choice> {
  const range = rangeFor(job, goal)
  if (!ffmpeg.filters.has('libvmaf') || Math.min(job.look.width, job.look.height) < MEASURABLE) {
    const crf = FORMATS[job.format].usual + Math.round((94 - goal) * (isFine(job.format) ? 1.5 : 0.8))
    return { crf: Math.min(range.careful, Math.max(range.best, crf)), score: undefined }
  }
  const parts = samples(seconds, job.gif)
  const model = job.look.height >= LARGE ? 'model=version=vmaf_4k_v0.6.1:' : ''
  const search = {
    ...range,
    start: start ?? Math.round((range.best + range.careful) / 2),
    step: STEP[job.format],
  }
  /** Compares two streams with the names `a` for the original and `b` for the new one. */
  const compare = async (inputs: string[], graph: string): Promise<number> => {
    const all = [...inputs, '-filter_complex', `${graph};[b][a]libvmaf=${model}n_threads=4`]
    const messages = await ffmpeg.run([...all, '-f', 'null', '-'])
    const score = /VMAF score: ([\d.]+)/.exec(messages)?.[1]
    if (score === undefined) throw new Error('ffmpeg could not measure the quality')
    return Number(score)
  }
  const measureClear = (crf: number, filters: string): Promise<number> =>
    withFolder(async (folder) => {
      const { inputs, graph } = partsOf(file, parts, filters, job)
      const files = await encodeClear(ffmpeg, job, crf, { inputs, graph: graph + paceOf(job) }, folder)
      const original = partsOf(file, parts, filters, job, files.length)
      const made = decodeClear(files)
      return compare(
        [...made.inputs, ...original.inputs],
        `${original.graph},${onBoth('o')}[a];${made.graph},${onBoth('n')}[b]`,
      )
    })
  const measure = (crf: number, filters: string): Promise<number> =>
    withTemporary(async (target) => {
      const { inputs, graph } = partsOf(file, parts, filters, job)
      const [quiet, plain] = [
        ['-loglevel', 'error'],
        ['-an', '-fps_mode', 'passthrough'],
      ]
      const from = [
        ...quiet,
        ...inputs,
        '-filter_complex',
        `${graph}${paceOf(job)}[v]`,
        '-map',
        '[v]',
        ...plain,
      ]
      await ffmpeg.run([...from, ...videoArguments(job, crf), `file:${target}`])
      const original = partsOf(file, parts, filters, job, 1)
      return compare(
        ['-i', `file:${target}`, ...original.inputs],
        `${original.graph},format=yuv420p[a];[0:V:0]${NUMBERED},format=yuv420p[b]`,
      )
    })
  // An HDR original gets the same normal colors before the comparison.
  const run = job.look.alpha ? measureClear : measure
  return withFilters(job.look, (filters) => searchQuality(search, goal, (crf) => run(crf, filters)))
}
