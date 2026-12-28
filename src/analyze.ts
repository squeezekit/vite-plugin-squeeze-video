import { readFile } from 'node:fs/promises'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { picturesOf, readGif, type Pictures } from './gif.ts'
import { signalOf } from './hdr.ts'

export const GIF_FILE: RegExp = /\.gif$/i

export interface Sound {
  codec: string
  channels: number
  /** Kilobits per second, when the file says it. */
  bitrate: number | undefined
  /** Every sample is zero, or so quiet that nobody can hear it. */
  silent: boolean
}

export interface Analysis {
  codec: string
  /** The size on the screen: turned like the file says, and with square pixels. */
  width: number
  height: number
  /** Pictures per second. */
  rate: number
  seconds: number
  /** The names of the pixel format and the colors, such as `yuv420p` and `bt709`. */
  pixels: string
  colors: string[]
  /** Some pixels can be transparent. */
  transparent: boolean
  interlaced: boolean
  /** Brighter than normal screens can show. */
  hdr: boolean
  /** Dolby Vision in its own colors, which no other player understands. Missing for all other videos. */
  dolbyOnly?: true
  /** How many pictures there are for each one that is stored as a whole. */
  keyEvery: number
  sound: Sound | undefined
  /** The pictures of a GIF. Missing for all other videos. */
  gif?: Pictures
}

/** Sounds below this volume in decibels are silence. */
const SILENCE = -80

const numberIn = (text: string, pattern: RegExp): number | undefined => {
  const found = pattern.exec(text)?.[1]
  return found === undefined ? undefined : Number(found)
}

const countOf = (progress: string): number =>
  Number([...progress.matchAll(/^frame=\s*(\d+)/gm)].at(-1)?.[1] ?? 0)

/**
 * Most files with Dolby Vision, such as those from iPhones, contain a picture for other players too.
 * Profile 5 does not, and newer ones say so with a zero.
 */
function isDolbyOnly(details: string): boolean {
  const found = /DOVI configuration record: .*?profile: (\d+).*?compatibility id: (\d+)/.exec(details)
  return found !== null && (found[1] === '5' || (Number(found[1]) >= 8 && found[2] === '0'))
}

/** Reads what a video is. There are only messages for people, because not every ffmpeg has ffprobe. */
export function parseAbout(text: string): Omit<Analysis, 'keyEvery'> | undefined {
  const [input = '', output = ''] = text.split(/^Output #0/m)
  const index = /^ +Stream #0:(\d+) -> #0:0/m.exec(input)?.[1]
  // The line about a stream, with the lines about its metadata.
  const streams = input.split(/^ +Stream (?=#)/m).slice(1)
  const own = streams.find((part) => new RegExp(`^#0:${index}\\b.*?: Video: `).test(part)) ?? ''
  const details = own.slice(own.indexOf('Video: ') + 7)
  const shown = /^ +Stream #0:0.*: Video: .*?, (\d+)x(\d+)(?: \[SAR (\d+):(\d+))?/m.exec(output)
  const [line = ''] = details.split('\n')
  const [, codec, pixels, extra = ''] = /^(\w+).*?, (\w+)(?:\(([^)]*)\))?, \d+x\d+/.exec(line) ?? []
  if (!shown || !codec || !pixels) return undefined
  const time = /Duration: (\d+):(\d+):([\d.]+)/.exec(input)
  const colors = extra.split(/[,/]\s*/)
  // One pixel can be wider than it is high. Browsers stretch the width then.
  const stretch = shown[3] ? Number(shown[3]) / Number(shown[4]) : 1

  const heard = /^ +Stream #0:\d+.*?: Audio: (\w+)(.*)$/m.exec(input)
  const channels = heard && /, (mono|stereo|(\d+)\.(\d)|(\d+) channels)/.exec(heard[2]!)
  return {
    codec,
    width: Math.round(Number(shown[1]) * stretch),
    height: Number(shown[2]),
    rate: numberIn(line, /, ([\d.]+) fps/) ?? numberIn(line, /, ([\d.]+) tbr/) ?? 30,
    seconds: time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0,
    pixels,
    colors,
    transparent:
      /^(?:yuva|gbrap|rgba|bgra|argb|abgr|ya\d|pal8)/.test(pixels) || /alpha_mode\s*: 1/i.test(details),
    interlaced: /\b(?:top|bottom) (?:first|coded)/.test(extra),
    hdr: signalOf(colors) !== undefined,
    ...(isDolbyOnly(details) && { dolbyOnly: true }),
    sound: heard
      ? {
          codec: heard[1]!,
          channels: channels
            ? channels[1] === 'mono'
              ? 1
              : channels[1] === 'stereo'
                ? 2
                : Number(channels[2] ?? channels[4]) + Number(channels[3] ?? 0)
            : 2,
          bitrate: numberIn(heard[2]!, /, (\d+) kb\/s/),
          silent: false,
        }
      : undefined,
  }
}

/**
 * Looks at a GIF. Many have transparent pixels only because they store what changes between two
 * pictures. That is why the finished pictures decide whether it is transparent.
 */
async function analyzeGif(ffmpeg: Ffmpeg, file: string): Promise<Analysis> {
  const gif = readGif(await readFile(file))
  const { width, height, times, open } = gif
  const pictures = picturesOf(gif)
  const { count } = pictures
  const seconds = times.reduce((sum, time) => sum + time, 0) / 100
  let transparent = open
  if (count > 1 && !open) {
    let output = ''
    const lowest = 'alphaextract,signalstats,metadata=mode=print:key=lavfi.signalstats.YMIN:file=-'
    const args = ['-loglevel', 'error', '-i', `file:${file}`, '-map', '0:V:0', '-vf', lowest]
    await ffmpeg.run([...args, '-fps_mode', 'passthrough', '-f', 'null', '-'], (chunk) => {
      output += chunk.toString()
    })
    const values = [...output.matchAll(/YMIN=(\d+)/g)].map(([, value]) => Number(value))
    if (values.length !== count) throw new Error(`ffmpeg can only read ${values.length} of ${count} pictures`)
    transparent = values.some((value) => value < 255)
  }
  return {
    codec: 'gif',
    width,
    height,
    rate: count / seconds,
    seconds,
    pixels: 'bgra',
    colors: [],
    transparent,
    interlaced: false,
    hdr: false,
    keyEvery: count,
    sound: undefined,
    gif: pictures,
  }
}

/** Looks at a video: its size, its colors, and what the sound is like. */
export async function analyze(ffmpeg: Ffmpeg, file: string): Promise<Analysis> {
  if (GIF_FILE.test(file)) return analyzeGif(ffmpeg, file)
  const input = ['-i', `file:${file}`]
  /** Counts pictures without decoding them. */
  const count = async (...only: string[]): Promise<number> => {
    let progress = ''
    const add = (chunk: Buffer): void => void (progress += chunk.toString())
    const all = ['-loglevel', 'error', ...input, '-map', '0:V:0', '-c', 'copy', ...only]
    await ffmpeg.run([...all, '-progress', 'pipe:1', '-f', 'null', '-'], add)
    return countOf(progress)
  }
  const text = await ffmpeg.run([...input, '-map', '0:V:0', '-frames:v', '1', '-f', 'null', '-'])
  const about = parseAbout(text)
  if (!about) throw new Error('ffmpeg does not say what is in it')
  const [whole, all, volume] = await Promise.all([
    // The option `-skip_frame nokey` would be shorter, but the decoder for VP9 ignores it.
    count('-bsf:v', 'noise=drop=not(key)'),
    count(),
    about.sound &&
      ffmpeg.run([...input, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-']).then(
        // Without any sample there is no volume.
        (messages) => numberIn(messages, /max_volume: (-?[\d.]+|-inf) dB/) ?? -Infinity,
      ),
  ])
  return {
    ...about,
    seconds: about.seconds || all / about.rate,
    keyEvery: Math.max(1, Math.round(all / Math.max(1, whole))),
    sound: about.sound && { ...about.sound, silent: !(volume! > SILENCE) },
  }
}
