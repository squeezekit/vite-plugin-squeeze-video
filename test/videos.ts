import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Signal } from '../src/hdr.ts'
import { ffmpeg, TMP } from './helpers.ts'

export interface VideoRequest {
  width?: number
  height?: number
  seconds?: number
  rate?: number
  /** A source of pictures for ffmpeg, without its size. */
  picture?: string
  /** A source of sound for ffmpeg. */
  sound?: string
  extension?: string
  /** Comes before the output. */
  extra?: string[]
}

export const TONE = 'sine=frequency=440:sample_rate=48000'
export const SILENCE = 'anullsrc=r=48000:cl=stereo'

/** Creates a video with bars, colors and a running number. It is larger than it has to be. */
export async function video(request: VideoRequest = {}): Promise<Buffer> {
  const { width = 320, height = 180, seconds = 1, rate = 30, picture = 'testsrc2', sound } = request
  const { extension = 'mp4', extra = ['-c:v', 'libx264', '-crf', '4', '-preset', 'ultrafast'] } = request
  await mkdir(TMP, { recursive: true })
  const file = path.join(TMP, `${randomUUID()}.${extension}`)
  const source = `${picture}${picture.includes('=') ? ':' : '='}size=${width}x${height}:rate=${rate}`
  const inputs = ['-f', 'lavfi', '-i', source, ...(sound ? ['-f', 'lavfi', '-i', sound] : [])]
  ffmpeg([...inputs, '-t', String(seconds), '-pix_fmt', 'yuv420p', ...extra, file])
  return readFile(file)
}

/** Orange, in a circle that moves to the right. All around it is blue, which nobody should ever see. */
const CIRCLE = 'hypot(X-50-N,Y-45)'
export const ORANGE: Color = [255, 140, 20]

export interface ClearRequest {
  /** How ffmpeg writes it. The usual one is QuickTime Animation. */
  extra?: string[]
  extension?: string
  sound?: string
  width?: number
  height?: number
  seconds?: number
  /** How opaque the outside of the circle is, from 0 to 255. */
  outside?: number
}

/** A transparent video. */
export async function clearVideo(request: ClearRequest = {}): Promise<Buffer> {
  const { width = 160, height = 90, seconds = 1, extension = 'mov', outside = 0, sound } = request
  const { extra = ['-c:v', 'qtrle', '-pix_fmt', 'argb'] } = request
  const inside = `lt(${CIRCLE},36)`
  const [r, g, b] = [`255*${inside}`, `140*${inside}`, `if(${inside},20,255)`]
  // The edge is four pixels wide.
  const a = `max(${outside},clip((34-${CIRCLE})*64,0,255))`
  const paint = `format=rgba,geq=r='${r}':g='${g}':b='${b}':a='${a}'`
  await mkdir(TMP, { recursive: true })
  const file = path.join(TMP, `${randomUUID()}.${extension}`)
  const picture = ['-f', 'lavfi', '-i', `color=black:size=${width}x${height}:rate=30,${paint}`]
  const heard = sound ? ['-f', 'lavfi', '-i', sound] : []
  ffmpeg([...picture, ...heard, '-t', String(seconds), ...extra, file])
  return readFile(file)
}

export const GLASS_VP9 = ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '10', '-b:v', '0']

/** The first picture with red, green, blue and opacity. ffmpeg before 7.1 cannot do this for HEVC. */
export async function clearPicture(content: Uint8Array, extension: 'mp4' | 'webm'): Promise<Uint8Array> {
  const decoder = extension === 'webm' ? ['-c:v', 'libvpx-vp9'] : []
  const one = [...decoder, '-i', await saved(content, extension), '-frames:v', '1']
  return new Uint8Array(ffmpeg([...one, '-vf', 'format=rgba', '-f', 'rawvideo', 'pipe:1']))
}

/** Writes a file for ffmpeg. */
export async function saved(content: Uint8Array, extension = 'mp4'): Promise<string> {
  await mkdir(TMP, { recursive: true })
  const file = path.join(TMP, `${randomUUID()}.${extension}`)
  await writeFile(file, content)
  return file
}

export type Color = [red: number, green: number, blue: number]

/** Light in nits as a signal, with the formulas of ITU-R BT.2100 in the other direction. */
export function toSignal(nits: Color, signal: Signal): Color {
  if (signal === 'pq') {
    const part = nits.map((value) => (value / 10_000) ** (2610 / 16384))
    return part.map(
      (value) => ((3424 / 4096 + (2413 / 128) * value) / (1 + (2392 / 128) * value)) ** (2523 / 32),
    ) as Color
  }
  const brightness = (0.2627 * nits[0] + 0.678 * nits[1] + 0.0593 * nits[2]) / 1000
  const [a, b, c] = [0.17883277, 0.28466892, 0.55991073]
  return nits.map((value) => {
    const scene = brightness > 0 ? value / 1000 / brightness ** (1 - 1 / 1.2) : 0
    return Math.min(1, scene <= 1 / 12 ? Math.sqrt(3 * scene) : a * Math.log(12 * scene - b) + c)
  }) as Color
}

/** The light of a normal color from 0 to 255 in BT.2020, when white has 203 nits. */
export function lightOf(color: Color): Color {
  const [red, green, blue] = color.map((value) => 203 * (value / 255) ** 2.4) as Color
  return [
    0.627404 * red + 0.329283 * green + 0.043313 * blue,
    0.069097 * red + 0.91954 * green + 0.011362 * blue,
    0.016391 * red + 0.088013 * green + 0.895595 * blue,
  ]
}

/** What cameras write about the screen that a video was made for. */
const BRIGHTNESS =
  'mastering-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):cll=1000,400'

/** An HDR video of one picture. `paint` returns the signal at a place, from 0 to 1. */
export async function hdrVideo(
  signal: Signal,
  paint: (x: number, y: number) => Color,
  {
    width = 320,
    height = 180,
    pixels = 'yuv420p10le',
    matrix = 'bt2020nc',
    codec = ['-c:v', 'libx264', '-crf', '4', '-x264-params', BRIGHTNESS],
  } = {},
): Promise<Buffer> {
  const [columns, rows] = [width / 2, height / 2]
  const picture = new Uint16Array(width * height * 1.5)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [red, green, blue] = paint(x / width, y / height)
      const bright = 0.2627 * red + 0.678 * green + 0.0593 * blue
      picture[y * width + x] = Math.round(64 + 876 * bright)
      // Colors are stored for blocks of 2x2 pixels.
      const place = width * height + (y >> 1) * columns + (x >> 1)
      picture[place] = Math.round(512 + (896 * (blue - bright)) / 1.8814)
      picture[place + columns * rows] = Math.round(512 + (896 * (red - bright)) / 1.4746)
    }
  }
  const raw = await saved(new Uint8Array(picture.buffer), 'yuv')
  const file = raw.replace(/yuv$/, 'mp4')
  const input = [
    '-f',
    'rawvideo',
    '-pix_fmt',
    'yuv420p10le',
    '-s',
    `${width}x${height}`,
    '-r',
    '30',
    '-i',
    raw,
  ]
  const transfer = signal === 'hlg' ? 'arib-std-b67' : 'smpte2084'
  const colors = `range=tv:colorspace=${matrix}:color_primaries=bt2020:color_trc=${transfer}`
  const filters = ['-vf', `loop=29:1:0,format=${pixels},setparams=${colors}`]
  ffmpeg([...input, ...filters, ...codec, file])
  return readFile(file)
}

/** Writes into an MP4 file with H.264 that it is Dolby Vision, as phones and streaming services do. */
export function withDolby(file: Buffer, profile: number, compatibility: number): Buffer {
  const box = Buffer.alloc(32)
  box.writeUInt32BE(box.length)
  box.write('dvcC', 4, 'latin1')
  box[8] = 1
  // A level of 4, and that there are a picture and its data.
  box.writeUInt16BE((profile << 9) | (4 << 3) | 0b101, 10)
  box[12] = compatibility << 4
  const changed = Buffer.from(file)
  const at = (name: string): number => file.lastIndexOf(name) - 4
  const end = at('avc1') + file.readUInt32BE(at('avc1'))
  for (const name of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'avc1']) {
    changed.writeUInt32BE(file.readUInt32BE(at(name)) + box.length, at(name))
  }
  return Buffer.concat([changed.subarray(0, end), box, changed.subarray(end)])
}

/** A hash of each picture and each part of the sound. */
export async function frames(content: Uint8Array, extension = 'mp4'): Promise<string[]> {
  const text = ffmpeg(['-i', await saved(content, extension), '-f', 'framemd5', 'pipe:1']).toString()
  return text.split('\n').filter((line) => line && !line.startsWith('#'))
}

/** What a video and its first picture say besides the picture, such as how bright it is. */
export async function notes(content: Uint8Array): Promise<string[]> {
  const { execFileSync } = await import('node:child_process')
  const args = ['-v', 'error', '-show_streams', '-show_frames', '-read_intervals', '%+#1']
  const text = execFileSync('ffprobe', [...args, await saved(content)]).toString()
  return [...text.matchAll(/^side_data_type=(.+)$/gm)].map(([, name]) => name!)
}

export interface About {
  codec: string
  width: number
  height: number
  frames: number
  pixels: string
  colors: string
  audio: string | undefined
}

/** What ffprobe says about a video. */
export async function about(content: Uint8Array, extension = 'mp4'): Promise<About> {
  const { execFileSync } = await import('node:child_process')
  const file = await saved(content, extension)
  const args = ['-v', 'error', '-count_packets', '-show_streams', '-of', 'json', file]
  const { streams } = JSON.parse(execFileSync('ffprobe', args).toString()) as {
    streams: Record<string, string>[]
  }
  const picture = streams.find((stream) => stream['codec_type'] === 'video')!
  const audio = streams.find((stream) => stream['codec_type'] === 'audio')
  return {
    codec: picture['codec_name']!,
    width: Number(picture['width']),
    height: Number(picture['height']),
    frames: Number(picture['nb_read_packets']),
    pixels: picture['pix_fmt']!,
    colors: `${picture['color_range']} ${picture['color_space']} ${picture['color_primaries']} ${picture['color_transfer']}`,
    audio: audio?.['codec_name'],
  }
}
