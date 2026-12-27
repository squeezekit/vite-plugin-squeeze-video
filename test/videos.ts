import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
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

/** Writes a file for ffmpeg. */
export async function saved(content: Uint8Array, extension = 'mp4'): Promise<string> {
  await mkdir(TMP, { recursive: true })
  const file = path.join(TMP, `${randomUUID()}.${extension}`)
  await writeFile(file, content)
  return file
}

/** A hash of each picture and each part of the sound. */
export async function frames(content: Uint8Array, extension = 'mp4'): Promise<string[]> {
  const text = ffmpeg(['-i', await saved(content, extension), '-f', 'framemd5', 'pipe:1']).toString()
  return text.split('\n').filter((line) => line && !line.startsWith('#'))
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
