import type { Analysis } from './analyze.ts'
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
  /** The colors that a new file has to say, because the original does not. */
  colors: Colors | undefined
}

export interface EncodeJob {
  format: VideoFormat
  look: Look
  effort: Effort
  /** Pictures that are stored as a whole come at least this often. */
  keyEvery: number
  /** `copy` takes the sound as it is. */
  sound: 'copy' | { channels: 1 | 2; bitrate: number } | false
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

/**
 * Browsers guess the colors of an H.264 video from its size, and Safari does it in another way than
 * Chrome. Without a word about them, a new file of the same size looks like the original everywhere.
 */
function withColors(look: Look, format: VideoFormat, { width, height }: Analysis): Look {
  const isSame = format === 'h264' && look.width === width && look.height === height
  return isSame ? { ...look, colors: undefined } : look
}

/** Colors of videos are stored for blocks of 2x2 pixels. */
const even = (length: number): number => Math.max(2, Math.round(length / 2) * 2)

/** The reason why a video has to stay as it is. */
export function reasonToKeep({ transparent, interlaced, hdr }: Analysis): string | undefined {
  if (transparent) return 'it is transparent, and MP4 files for all browsers are not'
  if (hdr) return 'it has HDR colors, which would look wrong on other screens'
  if (interlaced) return 'it is interlaced, like old recordings for TV'
  return undefined
}

/** Whether all browsers play the original, when its name is right too. */
export const playsEverywhere = ({ codec, pixels, sound }: Analysis, file: string): boolean =>
  /\.(?:mp4|m4v)$/i.test(file) &&
  codec === 'h264' &&
  /^yuvj?420p$/.test(pixels) &&
  (!sound || /^(?:aac|mp3)$/.test(sound.codec))

export function lookOf(analysis: Analysis, maxSize: number | false, maxWidth?: number): Look {
  const { width, height, rate, colors } = analysis
  const scale = Math.min(1, maxSize ? maxSize / Math.max(width, height) : 1, maxWidth ? maxWidth / width : 1)
  // Most browsers look at the height when a video does not say its colors.
  const known = colors.some((name) => /^(?:bt|smpte|gbr|bt2020)/.test(name))
  return {
    width: even(width * scale),
    height: even(height * scale),
    every: Math.max(1, Math.ceil(rate / MOST_PICTURES - 0.01)),
    colors: known ? undefined : height >= 720 ? HD : SD,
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
  const { codec, keyEvery, rate, seconds, sound } = analysis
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
  }
}
