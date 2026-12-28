import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import type { Analysis } from './analyze.ts'
import { GIF_VERSION, type Pictures } from './gif.ts'
import { HDR_VERSION, signalOf, type Hdr } from './hdr.ts'
import type { Effort, Settings, VideoFormat } from './options.ts'

/** Names of the colors, for browsers and ffmpeg. */
export interface Colors {
  matrix: string
  primaries: string
  transfer: string
}

/** What a picture of the new video is like. */
export interface Look {
  width: number
  height: number
  /** Takes only every second picture, or every third one, and so on. */
  every: number
  /** The colors that a new file has to say, because the original does not, or has others. */
  colors: Colors | undefined
  /** How the original stores HDR colors, which become normal ones. Missing for all other videos. */
  hdr?: Hdr
  /** How many pixels a GIF needs on the right and at the bottom. Missing for all other videos. */
  gif?: { version: number; right: number; bottom: number }
}

export interface EncodeJob {
  format: VideoFormat
  look: Look
  effort: Effort
  /** Pictures that are stored as a whole come at least this often. */
  keyEvery: number
  /** `copy` takes the sound as it is. */
  sound: 'copy' | { channels: 1 | 2; bitrate: number } | false
  /** The pictures of a GIF. Missing for all other videos. */
  gif?: Pictures
}

/** Screens show 60 pictures per second, or a little more. */
const MOST_PICTURES = 60
/** Time between two whole pictures, in seconds. Players can only jump to one of them quickly. */
const KEY_SECONDS = 5
/** With whole pictures this close, somebody moves through the video by scrolling or dragging. */
const CLOSE_KEYS = 0.55
/** These store every picture as a whole, whatever the video is for. */
const EDITING = new Set(['prores', 'dnxhd', 'mjpeg', 'rawvideo', 'huffyuv', 'ffv1', 'cfhd', 'png', 'qtrle'])
/** AAC up to this many kilobits per second is small enough. */
const SMALL_SOUND = 200

const HD: Colors = { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709' }
const SD: Colors = { matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m' }
/** With the usual transfer for videos, Safari shows gray lighter than in the GIF and on the page. */
const SCREEN: Colors = { matrix: 'bt709', primaries: 'bt709', transfer: 'iec61966-2-1' }

/**
 * Browsers guess the colors of an H.264 video from its size, and Safari does it in another way than
 * Chrome. Without a word about them, a new file of the same size looks like the original everywhere.
 */
function withColors(look: Look, format: VideoFormat, { width, height }: Analysis): Look {
  const isSame = format === 'h264' && look.width === width && look.height === height
  return isSame && !look.hdr && !look.gif ? { ...look, colors: undefined } : look
}

/** Colors of videos are stored for blocks of 2x2 pixels. */
const even = (length: number): number => Math.max(2, Math.round(length / 2) * 2)

/** The reason why the plugin cannot know how the colors of a video should look. */
export function strangeColors({ dolbyOnly, hdr, colors }: Analysis): string | undefined {
  if (dolbyOnly) return 'it is Dolby Vision without a picture for other players'
  if (!hdr) return undefined
  // The names of the matrix and the primaries come before the one of the signal.
  const end = colors.findIndex((name) => signalOf([name]))
  const usual = colors
    .slice(Math.max(0, end - 2), end)
    .every((name) => /^(?:bt2020(?:nc)?|unknown)$/.test(name))
  return usual ? undefined : 'it has HDR colors of an unusual kind'
}

/** The reason why a video has to stay as it is. */
export function reasonToKeep(analysis: Analysis): string | undefined {
  if (analysis.gif?.count === 1) return 'it has only one picture'
  if (analysis.transparent) return 'it is transparent, and MP4 files for all browsers are not'
  const strange = strangeColors(analysis)
  if (strange) return strange
  if (analysis.interlaced) return 'it is interlaced, like old recordings for TV'
  return undefined
}

/** What changes HDR colors. All usual builds of ffmpeg have these filters. */
const HDR_FILTERS = ['lut3d', 'sidedata']

/** The reason why an ffmpeg cannot create the colors of a new video. */
export function cannotPaint({ hdr }: Look, { file, filters }: Ffmpeg): string | undefined {
  const missing = hdr && HDR_FILTERS.find((name) => !filters.has(name))
  return missing && `it has HDR colors, and ${file} has no filter "${missing}" to change them`
}

/** Whether all browsers play the original, when its name is right too. */
export const playsEverywhere = ({ codec, pixels, sound }: Analysis, file: string): boolean =>
  /\.(?:mp4|m4v)$/i.test(file) &&
  codec === 'h264' &&
  /^yuvj?420p$/.test(pixels) &&
  (!sound || /^(?:aac|mp3)$/.test(sound.codec))

export function lookOf(analysis: Analysis, maxSize: number | false, maxWidth?: number): Look {
  const { width, height, rate, colors, gif } = analysis
  const scale = Math.min(1, maxSize ? maxSize / Math.max(width, height) : 1, maxWidth ? maxWidth / width : 1)
  if (gif) {
    // Many GIFs have an odd size. Scaling them by one pixel would blur text and thin lines.
    const [right, bottom] = scale === 1 ? [width % 2, height % 2] : [0, 0]
    const size = { width: even(width * scale + right), height: even(height * scale + bottom) }
    return { ...size, every: 1, colors: SCREEN, gif: { version: GIF_VERSION, right, bottom } }
  }
  // Most browsers look at the height when a video does not say its colors.
  const known = colors.some((name) => /^(?:bt|smpte|gbr|bt2020)/.test(name))
  const signal = signalOf(colors)
  return {
    width: even(width * scale),
    height: even(height * scale),
    every: Math.max(1, Math.ceil(rate / MOST_PICTURES - 0.01)),
    colors: signal ? HD : known ? undefined : height >= 720 ? HD : SD,
    ...(signal && { hdr: { signal, range: colors.includes('pc') ? 'pc' : 'tv', version: HDR_VERSION } }),
  }
}

export function planJob(
  analysis: Analysis,
  look: Look,
  format: VideoFormat,
  { effort, sound: wanted }: { effort: Effort; sound: Settings['sound'] },
  /** The element never plays the sound. */
  unheard: boolean,
): EncodeJob {
  const { codec, keyEvery, rate, seconds, sound, gif } = analysis
  const pictures = rate / look.every
  const keySeconds = keyEvery / rate
  // A very short video has only one, which says nothing.
  const close = !EDITING.has(codec) && keySeconds <= CLOSE_KEYS && keySeconds < seconds * 0.9
  const keeps = sound && wanted !== false && (wanted === true || !(unheard || sound.silent))
  const small = sound?.codec === 'aac' && sound.channels <= 2 && (sound.bitrate ?? Infinity) <= SMALL_SOUND
  return {
    format,
    look: withColors(look, format, analysis),
    effort,
    keyEvery: close
      ? Math.max(1, Math.round(keyEvery / look.every))
      : Math.max(1, Math.round(pictures * KEY_SECONDS)),
    sound: keeps
      ? small
        ? 'copy'
        : sound.channels === 1
          ? { channels: 1, bitrate: 96 }
          : { channels: 2, bitrate: 160 }
      : false,
    ...(gif && { gif }),
  }
}
