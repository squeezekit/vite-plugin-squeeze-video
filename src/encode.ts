import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { repairAv1 } from './mp4.ts'
import type { Effort, VideoFormat } from './options.ts'
import type { EncodeJob, Look } from './plan.ts'

interface Format {
  encoder: string
  /** The strongest and the weakest compression that make sense, as numbers for `-crf`. */
  range: { best: number; careful: number }
  /** Without a way to measure the quality. */
  usual: number
  presets: Record<Effort, string>
  settings(keyEvery: number): string[]
}

/**
 * `careful` is as far as the search goes. VMAF likes smooth pictures, and says that everything
 * is fine when skin loses its texture. Chosen by looking at enlarged parts of faces, rocks, water,
 * drawings and dark areas.
 */
export const FORMATS: Record<VideoFormat, Format> = {
  av1: {
    encoder: 'libsvtav1',
    range: { best: 24, careful: 36 },
    usual: 30,
    presets: { fast: '8', balanced: '6', best: '4' },
    // Ten bits do not make the file larger, and soft gradients get no stripes.
    settings: (keyEvery) => ['-g', String(keyEvery), '-pix_fmt', 'yuv420p10le'],
  },
  h264: {
    encoder: 'libx264',
    range: { best: 18, careful: 25 },
    usual: 22,
    presets: { fast: 'medium', balanced: 'slow', best: 'veryslow' },
    // The result depends on the number of threads, so it is the same on every computer.
    settings: (keyEvery) => ['-g', String(keyEvery), '-pix_fmt', 'yuv420p', '-threads', '8'],
  },
}

/** A part of a video, in seconds. */
export interface Part {
  start: number
  length: number
}

/** Changes pictures to their new size. */
export function filtersFor({ width, height, every, colors }: Look): string {
  const list: string[] = []
  if (every > 1) list.push(`select='not(mod(n,${every}))'`)
  // This comes first, because `scale` can also turn a picture into RGB for a poster.
  if (colors) {
    const { matrix, primaries, transfer } = colors
    list.push(`setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`)
  }
  list.push(`scale=${width}:${height}:flags=lanczos:out_range=tv`, 'setsar=1')
  return list.join(',')
}

/** Gives each picture a number instead of a time, so that the same ones are compared. */
export const NUMBERED = 'settb=1/30,setpts=N'

/** The inputs and filters for some parts of a file, one after the other. */
export function partsOf(
  file: string,
  parts: Part[],
  look: Look,
  first = 0,
): { inputs: string[]; graph: string } {
  const inputs = parts.flatMap(({ start, length }) => {
    const range = ['-ss', start.toFixed(3), '-t', length.toFixed(3)]
    return [...range, '-i', `file:${file}`]
  })
  const streams = parts.map((_, i) => `[${first + i}:V:0]setpts=PTS-STARTPTS[p${i}]`)
  const joined = `${parts.map((_, i) => `[p${i}]`).join('')}concat=n=${parts.length}`
  return { inputs, graph: `${streams.join(';')};${joined},${filtersFor(look)},${NUMBERED}` }
}

export const videoArguments = ({ format, effort, keyEvery }: EncodeJob, crf: number): string[] => {
  const { encoder, presets, settings } = FORMATS[format]
  return ['-c:v', encoder, '-preset', presets[effort], '-crf', String(crf), ...settings(keyEvery)]
}

/** Notes about the original and the encoder have no use in a browser. */
const PLAIN = ['-map_metadata', '-1', '-map_chapters', '-1', '-fflags', '+bitexact'].concat(
  ...['v', 'a'].map((kind) => [`-flags:${kind}`, '+bitexact']),
)

/** Runs something with a file that is removed afterwards. */
export async function withTemporary<T>(use: (file: string) => Promise<T>): Promise<T> {
  const file = path.join(tmpdir(), `squeeze-video-${randomUUID()}.mp4`)
  try {
    return await use(file)
  } finally {
    await rm(file, { force: true })
  }
}

/** Tells how many seconds of a video are done. */
export type OnProgress = (seconds: number) => void

export const readProgress =
  (report: OnProgress) =>
  (chunk: Buffer): void => {
    const time = [...chunk.toString().matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]
    if (time) report(Number(time) / 1e6)
  }

/** Creates a new file. The same input and settings always give the same bytes with one ffmpeg. */
export function encode(
  ffmpeg: Ffmpeg,
  file: string,
  job: EncodeJob,
  crf: number,
  report: OnProgress = () => {},
): Promise<Buffer> {
  const { sound, look } = job
  const heard =
    sound === false
      ? ['-an']
      : sound === 'copy'
        ? ['-map', '0:a:0', '-c:a', 'copy']
        : ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${sound.bitrate}k`, '-ac', String(sound.channels)]
  return withTemporary(async (target) => {
    const from = ['-loglevel', 'error', '-progress', 'pipe:1', '-i', `file:${file}`, '-map', '0:V:0']
    const pictures = ['-vf', filtersFor(look), '-fps_mode', 'passthrough', ...videoArguments(job, crf)]
    const all = [...from, ...heard, '-sn', '-dn', ...PLAIN, ...pictures, '-movflags', '+faststart']
    await ffmpeg.run([...all, `file:${target}`], readProgress(report))
    const output = await readFile(target)
    return job.format === 'av1' ? repairAv1(output) : output
  })
}
