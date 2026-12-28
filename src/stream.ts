import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { digest, fingerprint } from '@squeezekit/core'
import { cutMovie, type Fragment } from './fragments.ts'

/** Raise this when the same videos give other streams. */
const STREAM_VERSION = 1

/** What browsers call a playlist. They all know this name, and also take it from servers that send another one. */
const PLAYLIST_TYPE = 'application/vnd.apple.mpegurl'

export const PLAYLIST_FILE: RegExp = /\.m3u8$/i

/** A video that a stream can use as one of its qualities. */
export interface Quality {
  file: string
  width: number
  height: number
  /** Pictures per second. */
  rate: number
  /** The names of the codecs, such as `avc1.640028, mp4a.40.2`. */
  codecs: string
}

/** Several qualities of a video. The files are only cut when they are written. */
export interface Stream {
  /** The name of the folder with the parts. It stands for their content. */
  id: string
  /** The file that names the qualities. Players start with the first one. */
  playlist: string
  /** What a `<source>` says about it. */
  type: string
  qualities: { folder: string; file: string }[]
  files: number
  bytes: number
}

const folderOf = ({ width, height }: Quality): string => `${width}x${height}`
const partName = (number: number): string => `${number}.mp4`
const HEAD = 'head.mp4'
const LIST = 'list.m3u8'

/** Players may round the length of each part, and compare it with this. */
const longest = (parts: Fragment[]): number => Math.max(1, ...parts.map(({ seconds }) => Math.round(seconds)))

/**
 * The most data in one second, as the standard counts it: in parts that follow each other, and take
 * between a half and one and a half of the longest one together.
 */
function peakOf(parts: Fragment[]): number {
  const [least, most] = [longest(parts) * 0.5, longest(parts) * 1.5]
  let peak = 0
  for (const first of parts.keys()) {
    let [bytes, seconds] = [0, 0]
    for (const part of parts.slice(first)) {
      bytes += part.bytes
      seconds += part.seconds
      if (seconds > most) break
      if (seconds >= least) peak = Math.max(peak, (bytes * 8) / seconds)
    }
  }
  return peak || averageOf(parts)
}

const averageOf = (parts: Fragment[]): number => {
  const sum = (key: 'bytes' | 'seconds'): number => parts.reduce((total, part) => total + part[key], 0)
  return (sum('bytes') * 8) / sum('seconds')
}

const listOf = (parts: Fragment[]): string =>
  [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${longest(parts)}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${HEAD}"`,
    ...parts.flatMap(({ seconds }, i) => [`#EXTINF:${seconds.toFixed(5)},`, partName(i + 1)]),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')

/** Describes a stream. `qualities` are in the order in which players should try them. */
export async function createStream(qualities: Quality[]): Promise<Stream> {
  const lines: string[] = []
  const contents: string[] = []
  let [files, bytes] = [0, 0]
  let cuts: string | undefined
  for (const quality of qualities) {
    const file = await readFile(quality.file)
    contents.push(folderOf(quality), digest(file))
    const { head, parts } = cutMovie(file)
    const own = parts.map(({ start }) => start.toFixed(2)).join(' ')
    // The encoders got the same times. A player that changes the quality would skip or repeat something.
    if (own !== (cuts ??= own)) throw new Error('its qualities have no whole pictures at the same times')
    files += parts.length + 2
    bytes += head.length + parts.reduce((sum, part) => sum + part.bytes, 0)
    const { width, height, rate, codecs } = quality
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil(peakOf(parts))},AVERAGE-BANDWIDTH=${Math.ceil(averageOf(parts))},` +
        `CODECS="${codecs.replaceAll(' ', '')}",RESOLUTION=${width}x${height},FRAME-RATE=${rate.toFixed(3)},` +
        // Safari would offer captions that do not exist.
        'CLOSED-CAPTIONS=NONE',
    )
  }
  const id = digest(fingerprint([STREAM_VERSION, lines, contents]))
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    ...lines.flatMap((line, i) => [line, `${id}/${folderOf(qualities[i]!)}/${LIST}`]),
    '',
  ].join('\n')
  // A device that cannot play the largest version still plays the others.
  const [{ codecs }] = qualities as [Quality]
  return {
    id,
    playlist,
    type: `${PLAYLIST_TYPE}; codecs="${codecs}"`,
    qualities: qualities.map((quality) => ({ folder: folderOf(quality), file: quality.file })),
    files: files + 1,
    bytes: bytes + Buffer.byteLength(playlist),
  }
}

/** The folder that a playlist of `createStream` names. */
export const streamIn = (playlist: string): string | undefined => /^([\da-f]{16})\//m.exec(playlist)?.[1]

/** Calls `write` for all files next to the playlist, one after the other. */
export async function writeParts(
  { id, qualities }: Stream,
  write: (name: string, content: string | Uint8Array) => Promise<void> | void,
): Promise<void> {
  for (const { folder, file } of qualities) {
    const { head, parts } = cutMovie(await readFile(file))
    await write(`${id}/${folder}/${LIST}`, listOf(parts))
    await write(`${id}/${folder}/${HEAD}`, head)
    for (const [i, part] of parts.entries()) await write(`${id}/${folder}/${partName(i + 1)}`, part.content())
  }
}

/** Writes them into a folder. Files of a stream never change, because their folder has another name then. */
export const writeStream = (stream: Stream, target: string): Promise<void> =>
  writeParts(stream, async (name, content) => {
    const file = path.join(target, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  })
