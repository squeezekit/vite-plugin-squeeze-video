import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { decoderOf, filled } from './alpha.ts'
import { withBrowserTimes, type Pictures } from './gif.ts'
import { tableFor, type Hdr } from './hdr.ts'
import { joinHevc } from './hevc.ts'
import { readMovie, repairAv1 } from './mp4.ts'
import type { Effort } from './options.ts'
import type { Colors, EncodeJob, FileFormat, Look } from './plan.ts'

interface Format {
  encoder: string
  /** The strongest and the weakest compression that make sense, as numbers for `-crf`. */
  range: { best: number; careful: number }
  /** Without a way to measure the quality. */
  usual: number
  presets: Record<Effort, string>
  /** `isMask` is for the gray pictures that say how opaque each place is. */
  settings(keyEvery: number, isMask: boolean): string[]
}

/**
 * The colors and the gray pictures of HEVC are two videos that become one. They need the same kinds of
 * pictures in the same order, whatever is in them. Pictures that come before an earlier one (B-frames) are off, because
 * x265 moves them when a scene changes, and only sees some changes in one of the two.
 */
const hevcParameters = (keyEvery: number, isMask: boolean): string =>
  [
    `keyint=${keyEvery}:min-keyint=${keyEvery}:scenecut=0:open-gop=0`,
    'bframes=0:b-adapt=0:weightp=0',
    // The result depends on these, so they are the same on every computer.
    'frame-threads=4:pools=4:wpp=1',
    'info=0:log-level=error',
    // These make textures look better, and only add noise to edges.
    ...(isMask ? ['range=full:psy-rd=0:psy-rdoq=0:aq-mode=0:cutree=0'] : []),
  ].join(':')

interface Size {
  width: number
  height: number
}

/** With a shorter side, not every AV1 file can be created, and not every device can play it. */
export const SMALLEST_AV1 = 64
export const TOO_SMALL = 'it is too small for the AV1 encoder of this ffmpeg'

const tried = new WeakMap<Ffmpeg, Map<string, Promise<boolean>>>()
/**
 * Whether the AV1 encoder takes videos of this size. SVT-AV1 2.3, which Ubuntu 26.04 has, refuses a
 * side below `SMALLEST_AV1`. Others have their own limits, so this asks the encoder.
 */
export async function canBeAv1(ffmpeg: Ffmpeg, { width, height }: Size): Promise<boolean> {
  if (Math.min(width, height) >= SMALLEST_AV1) return true
  const sizes = tried.get(ffmpeg) ?? new Map<string, Promise<boolean>>()
  tried.set(ffmpeg, sizes)
  const size = `${width}x${height}`
  let known = sizes.get(size)
  if (!known) {
    const picture = ['-f', 'lavfi', '-i', `color=s=${size}:r=25:d=0.04`]
    known = ffmpeg
      .run(['-loglevel', 'error', ...picture, '-c:v', FORMATS.av1.encoder, '-f', 'null', '-'])
      .then(
        () => true,
        () => false,
      )
    sizes.set(size, known)
  }
  return known
}

/**
 * `careful` is as far as the search goes. VMAF likes smooth pictures, and says that everything
 * is fine when skin loses its texture. Chosen by looking at enlarged parts of faces, rocks, water,
 * drawings and dark areas.
 */
export const FORMATS: Record<FileFormat, Format> = {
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
  hevc: {
    encoder: 'libx265',
    range: { best: 18, careful: 29 },
    usual: 24,
    presets: { fast: 'medium', balanced: 'slow', best: 'slower' },
    settings: (keyEvery, isMask) => [
      '-pix_fmt',
      'yuv420p',
      '-tag:v',
      'hvc1',
      '-x265-params',
      hevcParameters(keyEvery, isMask),
    ],
  },
  vp9: {
    encoder: 'libvpx-vp9',
    range: { best: 22, careful: 40 },
    usual: 32,
    presets: { fast: '4', balanced: '2', best: '1' },
    settings: (keyEvery) => [
      '-pix_fmt',
      'yuva420p',
      '-deadline',
      'good',
      '-b:v',
      '0',
      '-g',
      String(keyEvery),
      '-keyint_min',
      String(keyEvery),
      '-row-mt',
      '1',
      '-threads',
      '8',
    ],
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

/** One more pixel with the color of the last one. */
const moreEdge = ({ right, bottom }: NonNullable<Look['gif']>): string[] =>
  right || bottom
    ? [`pad=iw+${right}:ih+${bottom}`, `fillborders=right=${right}:bottom=${bottom}:mode=smear`]
    : []

/** Turns the pictures of a GIF into those of a video. Its dither stays, because encoders smooth it anyway. */
const videoColors = (
  gif: NonNullable<Look['gif']>,
  { primaries, transfer, matrix }: Colors,
  size: string,
) => [
  'format=gbrp',
  ...moreEdge(gif),
  `scale=${size}:flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=${matrix}:out_range=tv`,
  `setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`,
]

/** Keeps the transparency. The colors get 16 bits and are premultiplied until the size is right, or edges get dark. */
function clearColors(
  { width, height, gif }: Look,
  { guessed }: NonNullable<Look['alpha']>,
  { primaries, transfer, matrix }: Colors,
  forImage: boolean,
): string {
  const named = `setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`
  const start = [
    ...(guessed ? [named] : []),
    ...(gif ? ['format=gbrap', ...moreEdge(gif)] : []),
    'scale=flags=lanczos+accurate_rnd+full_chroma_int',
    'format=gbrap16le',
    'premultiply=inplace=1',
    `scale=${width}:${height}:flags=lanczos+accurate_rnd`,
  ]
  const end = forImage
    ? ['format=rgba']
    : [
        `scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=${matrix}:out_range=tv`,
        'format=yuva420p',
        named,
      ]
  return `${start.join(',')},${filled(width, height)};[c]${end.join(',')}[v];[v][m]alphamerge`
}

/** Changes pictures to their new size. HDR colors need a file with a table. */
function filtersFor(look: Look, forImage: boolean, table = ''): string {
  const { width, height, every, colors, hdr, gif, alpha } = look
  const list: string[] = []
  if (every > 1) list.push(`select='not(mod(n,${every}))'`)
  if (alpha && colors) list.push(clearColors(look, alpha, colors, forImage))
  else if (hdr && colors) list.push(...normalColors(hdr, colors, `${width}:${height}`, table))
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
  { gif, look }: Pick<EncodeJob, 'gif' | 'look'>,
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
    return [...decoderOf(look.alpha), ...range, '-i', `file:${file}`]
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

export function videoArguments(job: EncodeJob, crf: number, isMask = false): string[] {
  const { encoder, presets, settings } = FORMATS[job.format]
  const speed = job.format === 'vp9' ? '-cpu-used' : '-preset'
  const usual = ['-c:v', encoder, speed, presets[job.effort], '-crf', String(crf)]
  return [...usual, ...settings(job.keyEvery, isMask), ...(inOrder(job) ? ['-bf', '0'] : [])]
}

/**
 * Keeps the exact time of each picture. ffmpeg would guess a number of pictures per second, and move
 * all of them to it. It also forgets how long the last picture of an AV1 file stays.
 */
const timesOf = ({ count, last }: Pictures, format: FileFormat): string[] => {
  const clock = ['-enc_time_base', '1:100']
  if (format !== 'av1') return clock
  return [...clock, '-bsf:v', `setts=pts=PTS:dts=DTS:duration='if(eq(N,${count - 1}),${last}/TB,DURATION)'`]
}

export const WEBM_SOUND_ENCODER = 'libopus'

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

/** Runs something with a folder that is removed afterwards. */
export async function withFolder<T>(use: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(tmpdir(), 'squeeze-video-'))
  try {
    return await use(folder)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

/** Runs something with the filters for a look. The table for HDR colors only exists until it is done. */
export function withFilters<T>(
  look: Look,
  use: (filters: string) => Promise<T>,
  /** The result is an image, and not a video. This only matters for transparent ones. */
  forImage = false,
): Promise<T> {
  const { hdr } = look
  if (!hdr) return use(filtersFor(look, forImage))
  return withTemporary(async (table) => {
    await writeFile(table, tableFor(hdr.signal))
    return use(filtersFor(look, forImage, table))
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

interface ClearRequest {
  inputs: string[]
  /** The filters for the pictures, without a name for the result. */
  graph: string
  sound?: string[]
  /** What keeps the times of a GIF. */
  times?: string[]
}

/**
 * Encodes a transparent video. For HEVC, the result are two files with the colors and with the gray
 * pictures, and for VP9 it is one.
 */
export async function encodeClear(
  ffmpeg: Ffmpeg,
  job: EncodeJob,
  crf: number,
  { inputs, graph, sound = ['-an'], times = [] }: ClearRequest,
  folder: string,
  onData?: (chunk: Buffer) => void,
): Promise<string[]> {
  const from = ['-loglevel', 'error', '-progress', 'pipe:1', ...inputs, '-filter_complex']
  const plain = ['-sn', '-dn', ...PLAIN, '-fps_mode', 'passthrough', ...times]
  if (job.format === 'hevc') {
    const [colors, mask] = ['colors', 'mask'].map((name) => path.join(folder, `${name}.mp4`)) as [
      string,
      string,
    ]
    const split =
      'split[x][y];[x]format=yuv420p[colors];[y]alphaextract,scale=out_range=pc,format=yuv420p[mask]'
    await ffmpeg.run(
      [
        ...from,
        `${graph},${split}`,
        '-map',
        '[colors]',
        ...sound,
        ...plain,
        ...videoArguments(job, crf),
        `file:${colors}`,
        '-map',
        '[mask]',
        '-an',
        ...plain,
        ...videoArguments(job, crf, true),
        `file:${mask}`,
      ],
      onData,
    )
    return [colors, mask]
  }
  const file = path.join(folder, 'video.webm')
  const [first, second] = ['1', '2'].map((pass) => [
    '-pass',
    pass,
    '-passlogfile',
    path.join(folder, 'passes'),
  ])
  const all = [...from, `${graph}[v]`, '-map', '[v]']
  const pictures = [...plain, ...videoArguments(job, crf)]
  await ffmpeg.run([...all, '-an', ...pictures, ...first!, '-f', 'null', '-'])
  // Browsers need the index to jump, and it is at the end otherwise.
  await ffmpeg.run([...all, ...sound, ...pictures, ...second!, '-cues_to_front', '1', `file:${file}`], onData)
  return [file]
}

/** The inputs and filters that show the files of a transparent video as one. */
export function decodeClear(files: string[]): { inputs: string[]; graph: string } {
  const [file, mask] = files
  if (!mask) {
    return { inputs: ['-c:v', 'libvpx-vp9', '-i', `file:${file}`], graph: `[0:V:0]${NUMBERED}` }
  }
  return {
    inputs: ['-i', `file:${file}`, '-i', `file:${mask}`],
    graph: `[0:V:0]${NUMBERED}[x];[1:V:0]${NUMBERED},extractplanes=y[y];[x][y]alphamerge`,
  }
}

/** Creates a new file. The same input and settings always give the same bytes with one ffmpeg. */
export function encode(
  ffmpeg: Ffmpeg,
  file: string,
  job: EncodeJob,
  crf: number,
  report: OnProgress = () => {},
): Promise<Buffer> {
  const { sound, look, gif, cuts } = job
  const heard =
    sound === false
      ? ['-an']
      : sound === 'copy'
        ? ['-map', '0:a:0', '-c:a', 'copy']
        : [
            '-map',
            '0:a:0',
            '-c:a',
            job.format === 'vp9' ? WEBM_SOUND_ENCODER : 'aac',
            '-b:a',
            `${sound.bitrate}k`,
            '-ac',
            String(sound.channels),
          ]
  const createClear = (source: string, filters: string): Promise<Buffer> =>
    withFolder(async (folder) => {
      const inputs = [...decoderOf(look.alpha), '-i', `file:${source}`]
      const request = {
        inputs,
        graph: `[0:V:0]${filters}`,
        sound: heard,
        ...(gif && { times: timesOf(gif, job.format) }),
      }
      const files = await encodeClear(ffmpeg, job, crf, request, folder, readProgress(report))
      const [first, second] = await Promise.all(files.map((name) => readFile(name)))
      return second ? joinHevc(readMovie(first!), readMovie(second)) : first!
    })
  const create = async (source: string, target: string, filters: string): Promise<Buffer> => {
    if (look.alpha) return createClear(source, filters)
    const from = ['-loglevel', 'error', '-progress', 'pipe:1', '-i', `file:${source}`, '-map', '0:V:0']
    const pictures = ['-vf', filters, '-fps_mode', 'passthrough', ...videoArguments(job, crf)]
    if (gif) pictures.push(...timesOf(gif, job.format))
    if (cuts) pictures.push('-force_key_frames', `expr:${cuts}`)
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
