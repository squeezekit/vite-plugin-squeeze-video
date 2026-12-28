import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { withBrowserTimes, type Pictures } from './gif.ts'
import { tableFor, type Hdr } from './hdr.ts'
import { repairAv1 } from './mp4.ts'
import type { Effort, VideoFormat } from './options.ts'
import type { Colors, EncodeJob, Look } from './plan.ts'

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

/** A part of a video, in seconds. For a GIF, it is in pictures. */
export interface Part {
  start: number
  length: number
}

/** A path for an option of a filter. The first round is for the option, and the second for the list. */
const escaped = (file: string): string =>
  file
    .replaceAll(path.sep, '/')
    .replace(/[\\':]/g, '\\$&')
    .replace(/[\\'[\],;]/g, '\\$&')

/** Turns HDR colors into normal ones, with 16 bits until the end. */
const normalColors = (
  { range }: Hdr,
  { primaries, transfer, matrix }: Colors,
  size: string,
  table: string,
) => [
  `scale=${size}:flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix=bt2020:in_range=${range}`,
  'format=gbrp16le',
  // With this way to read between the steps of the table, gray stays exactly gray.
  `lut3d=file=${escaped(table)}:interp=tetrahedral`,
  // Encoders would write down how bright the original is.
  'sidedata=mode=delete',
  `setparams=color_primaries=${primaries}:color_trc=${transfer}`,
  `scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=${matrix}:out_range=tv`,
]

/** Turns the pictures of a GIF into those of a video. Its dither stays, because encoders smooth it anyway. */
const videoColors = (
  { right, bottom }: NonNullable<Look['gif']>,
  { primaries, transfer, matrix }: Colors,
  size: string,
) => [
  'format=gbrp',
  // One more pixel with the color of the last one.
  ...(right || bottom
    ? [`pad=iw+${right}:ih+${bottom}`, `fillborders=right=${right}:bottom=${bottom}:mode=smear`]
    : []),
  `scale=${size}:flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=${matrix}:out_range=tv`,
  `setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`,
]

/** Changes pictures to their new size. HDR colors need a file with a table. */
function filtersFor({ width, height, every, colors, hdr, gif }: Look, table = ''): string {
  const list: string[] = []
  if (every > 1) list.push(`select='not(mod(n,${every}))'`)
  if (hdr && colors) list.push(...normalColors(hdr, colors, `${width}:${height}`, table))
  else if (gif && colors) list.push(...videoColors(gif, colors, `${width}:${height}`))
  else {
    // This comes first, because `scale` can also turn a picture into RGB for a poster.
    if (colors) {
      const { matrix, primaries, transfer } = colors
      list.push(`setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`)
    }
    list.push(`scale=${width}:${height}:flags=lanczos:out_range=tv`)
  }
  return [...list, 'setsar=1'].join(',')
}

/** Gives each picture a number instead of a time, so that the same ones are compared. */
export const NUMBERED = 'settb=1/30,setpts=N'

/** The inputs and filters for some parts of a file, one after the other. */
export function partsOf(
  file: string,
  parts: Part[],
  filters: string,
  { gif }: Pick<EncodeJob, 'gif'>,
  first = 0,
): { inputs: string[]; graph: string } {
  if (gif) {
    // A picture of a GIF can stay so long that a part of the time contains none.
    const chosen = parts.map(({ start, length }) => `between(n,${start},${start + length - 1})`)
    return {
      inputs: ['-i', `file:${file}`],
      graph: `[${first}:V:0]select='${chosen.join('+')}',${filters},${NUMBERED}`,
    }
  }
  const inputs = parts.flatMap(({ start, length }) => {
    const range = ['-ss', start.toFixed(3), '-t', length.toFixed(3)]
    return [...range, '-i', `file:${file}`]
  })
  const streams = parts.map((_, i) => `[${first + i}:V:0]setpts=PTS-STARTPTS[p${i}]`)
  const joined = `${parts.map((_, i) => `[p${i}]`).join('')}concat=n=${parts.length}`
  return { inputs, graph: `${streams.join(';')};${joined},${filters},${NUMBERED}` }
}

/**
 * Encoders give a picture more data when it stays longer. This lets the parts of a GIF have about
 * its speed, or their quality would be lower than the one of the whole video.
 */
export const paceOf = ({ gif }: Pick<EncodeJob, 'gif'>): string =>
  gif ? `,settb=1/1000,setpts=N*${Math.round(gif.usual * 1000)}` : ''

/**
 * MP4 files store when a picture is decoded, and players take the time until the next one as its
 * length. With pictures that are not in their order, a long last one would be gone too early.
 */
const inOrder = ({ format, gif }: EncodeJob): boolean => format === 'h264' && gif?.even === false

export function videoArguments(job: EncodeJob, crf: number): string[] {
  const { encoder, presets, settings } = FORMATS[job.format]
  const usual = ['-c:v', encoder, '-preset', presets[job.effort], '-crf', String(crf)]
  return [...usual, ...settings(job.keyEvery), ...(inOrder(job) ? ['-bf', '0'] : [])]
}

/**
 * Keeps the exact time of each picture. ffmpeg would guess a number of pictures per second, and move
 * all of them to it. It also forgets how long the last picture of an AV1 file stays.
 */
const timesOf = ({ count, last }: Pictures, format: VideoFormat): string[] => {
  const clock = ['-enc_time_base', '1:100']
  if (format !== 'av1') return clock
  return [...clock, '-bsf:v', `setts=pts=PTS:dts=DTS:duration='if(eq(N,${count - 1}),${last}/TB,DURATION)'`]
}

/** Notes about the original and the encoder have no use in a browser. */
const PLAIN = ['-map_metadata', '-1', '-map_chapters', '-1', '-fflags', '+bitexact'].concat(
  ...['v', 'a'].map((kind) => [`-flags:${kind}`, '+bitexact']),
)

/** Runs something with a file that is removed afterwards. */
export async function withTemporary<T>(use: (file: string) => Promise<T>, extension = 'mp4'): Promise<T> {
  const file = path.join(tmpdir(), `squeeze-video-${randomUUID()}.${extension}`)
  try {
    return await use(file)
  } finally {
    await rm(file, { force: true })
  }
}

/** Runs something with the filters for a look. The table for HDR colors only exists until it is done. */
export function withFilters<T>(look: Look, use: (filters: string) => Promise<T>): Promise<T> {
  const { hdr } = look
  if (!hdr) return use(filtersFor(look))
  return withTemporary(async (table) => {
    await writeFile(table, tableFor(hdr.signal))
    return use(filtersFor(look, table))
  }, 'cube')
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
  const { sound, look, gif } = job
  const heard =
    sound === false
      ? ['-an']
      : sound === 'copy'
        ? ['-map', '0:a:0', '-c:a', 'copy']
        : ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${sound.bitrate}k`, '-ac', String(sound.channels)]
  const create = async (source: string, target: string, filters: string): Promise<Buffer> => {
    const from = ['-loglevel', 'error', '-progress', 'pipe:1', '-i', `file:${source}`, '-map', '0:V:0']
    const pictures = ['-vf', filters, '-fps_mode', 'passthrough', ...videoArguments(job, crf)]
    if (gif) pictures.push(...timesOf(gif, job.format))
    const all = [...from, ...heard, '-sn', '-dn', ...PLAIN, ...pictures, '-movflags', '+faststart']
    await ffmpeg.run([...all, `file:${target}`], readProgress(report))
    const output = await readFile(target)
    return job.format === 'av1' ? repairAv1(output) : output
  }
  return withFilters(look, (filters) =>
    withTemporary(async (target) => {
      if (!gif) return create(file, target, filters)
      return withTemporary(async (source) => {
        await writeFile(source, withBrowserTimes(await readFile(file)))
        return create(source, target, filters)
      }, 'gif')
    }),
  )
}
