import { open, readFile } from 'node:fs/promises'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import type { Analysis } from './analyze.ts'
import { readGif } from './gif.ts'
import { boxesIn, findBoxes } from './mp4.ts'

/** Raise this when a transparent video gives other files than before. All other videos stay in the cache. */
export const ALPHA_VERSION = 1

/** How to read the transparency of a video. */
export interface Alpha {
  /** The usual decoder of ffmpeg leaves the transparency out, so another one has to read the file. */
  decoder?: string
}

/** Videos in WebM have a second video for the transparency. Only these decoders read it. */
const DECODERS: Record<string, string> = { vp9: 'libvpx-vp9', vp8: 'libvpx' }

/** A decoder writes 254 for some opaque pixels, and nobody can see that. */
const OPAQUE = 250
/** An index of a video is much smaller. */
const LARGEST_INDEX = 2 ** 28

/** Reads the index of an MP4 or QuickTime file, which can be larger than the memory. */
async function indexOf(file: string): Promise<Buffer | undefined> {
  const handle = await open(file)
  try {
    const header = Buffer.alloc(16)
    for (let at = 0; ;) {
      const { bytesRead } = await handle.read(header, 0, 16, at)
      if (bytesRead < 8) return undefined
      const short = header.readUInt32BE(0)
      const size = short === 1 && bytesRead === 16 ? Number(header.readBigUInt64BE(8)) : short
      const isIndex = header.toString('latin1', 4, 8) === 'moov'
      // The last box can say 0, and then goes until the end.
      if (size < 8 || (isIndex && size > LARGEST_INDEX)) return undefined
      if (isIndex) return (await handle.read(Buffer.alloc(size), 0, size, at)).buffer
      at += size
    }
  } finally {
    await handle.close()
  }
}

/** The number of a message about transparency. */
const TRANSPARENCY = 165

/**
 * Finds the second layer of an HEVC video, which says how opaque each place is. ffmpeg says nothing about it
 * before it decodes a picture, and versions before 7.1 do not know it at all. Returns the name of the codec.
 *
 * The settings can also say that the colors are premultiplied, which means darker where the picture is
 * transparent. Safari ignores this, and many files from Apple say it and are not. So nothing here
 * depends on it, and a new file looks like the original in Safari.
 */
export async function alphaLayer(file: string): Promise<string | undefined> {
  const index = /\.(?:mp4|m4v|mov)$/i.test(file) ? await indexOf(file) : undefined
  const list =
    index && findBoxes(index, 'stsd').find(({ content }) => /^h[ev][cv]1$/.test(nameAt(index, content)))
  if (!list) return undefined
  const [entry] = boxesIn(index, list.content + 8, list.end) ?? []
  const box = entry && boxesIn(index, entry.content + 78, entry.end)?.find(({ name }) => name === 'hvcC')
  if (!box) return undefined
  let isClear = false
  let at = box.content + 23
  for (let lists = index[at - 1]!; lists > 0 && at + 3 <= box.end; lists--) {
    const count = index.readUInt16BE(at + 1)
    at += 3
    for (let i = 0; i < count && at + 2 <= box.end; i++) {
      const part = index.subarray(at + 2, at + 2 + index.readUInt16BE(at))
      at += 2 + part.length
      // Videos with two eyes also have a second layer, but keep its settings somewhere else.
      if (((part[0]! & 1) << 5) | (part[1]! >> 3)) isClear = true
      if (part[0]! >> 1 === 39 && part[2] === TRANSPARENCY) isClear = true
    }
  }
  return isClear ? entry.name : undefined
}

/** The name of the codec, after a version and two sizes. */
const nameAt = (file: Buffer, content: number): string => file.toString('latin1', content + 12, content + 16)

/** The options in front of an input. */
export const decoderOf = (alpha: Alpha | undefined): string[] =>
  alpha?.decoder ? ['-c:v', alpha.decoder] : []

/**
 * Finds the lowest opacity in all pictures, from 0 to 255. Many files could be transparent, and are not. Returns
 * the values of all pictures, because a GIF needs to know how many there are.
 */
export async function lowestAlpha(ffmpeg: Ffmpeg, file: string, alpha?: Alpha): Promise<number[]> {
  let output = ''
  const lowest = 'format=gray,signalstats,metadata=mode=print:key=lavfi.signalstats.YMIN:file=-'
  const args = ['-loglevel', 'error', ...decoderOf(alpha), '-i', `file:${file}`, '-map', '0:V:0']
  const filters = ['-vf', `alphaextract,${lowest}`, '-fps_mode', 'passthrough']
  await ffmpeg.run([...args, ...filters, '-f', 'null', '-'], (chunk) => {
    output += chunk.toString()
  })
  return [...output.matchAll(/YMIN=(\d+)/g)].map(([, value]) => Number(value))
}

/** Whether the page is visible through a video. This looks at all pictures. */
export async function isVisible(ffmpeg: Ffmpeg, file: string, alpha: Alpha): Promise<boolean> {
  const lowest = await lowestAlpha(ffmpeg, file, alpha)
  if (lowest.length === 0) throw new Error('it has no picture')
  return lowest.some((value) => value < OPAQUE)
}

/**
 * Completes what is known about a video. The first look only says whether it can be transparent. `look`
 * says whether it is, or returns nothing without ffmpeg.
 */
export async function withAlpha(
  file: string,
  analysis: Analysis,
  look: (alpha: Alpha) => Promise<boolean | undefined>,
): Promise<Analysis> {
  const { codec, gif } = analysis
  const layer = codec === 'hevc' ? await alphaLayer(file) : undefined
  if (!analysis.transparent && !layer) return analysis
  if (gif) {
    // Its first look was at all pictures already.
    const { painted } = readGif(await readFile(file))
    if (painted) return { ...analysis, problem: 'it is transparent in a way that ffmpeg does not see' }
    return { ...analysis, alpha: {} }
  }
  const decoder = DECODERS[codec]
  const alpha: Alpha = decoder ? { decoder } : {}
  const problem = 'it is transparent, and ffmpeg cannot read that'
  const isSeen = await look(alpha).catch(() => undefined)
  if (isSeen === undefined) return { ...analysis, transparent: true, problem }
  return isSeen ? { ...analysis, transparent: true, alpha } : { ...analysis, transparent: false }
}

/** Each picture is this much smaller than the one before. */
const SHRINK = 4

/**
 * Gives transparent places the colors next to them. Files can have anything there, such as the whole room behind
 * a person, and encoders would spend data on it. Black would leave dark edges, because videos store
 * the colors for blocks of 2x2 pixels.
 *
 * It makes the picture smaller and smaller, until each pixel contains something visible. Then it puts the larger ones
 * on top of the smaller ones. The input has 16 bits, and its colors are premultiplied. The outputs are the
 * colors in `[c]`, and the opacity in `[m]`.
 */
export function filled(width: number, height: number): string {
  const sizes = [{ width, height }]
  while (Math.max(sizes.at(-1)!.width, sizes.at(-1)!.height) > 1) {
    const last = sizes.at(-1)!
    sizes.push({ width: Math.ceil(last.width / SHRINK), height: Math.ceil(last.height / SHRINK) })
  }
  const end = sizes.length - 1
  const steps = ['split=3[p0][q0][m0]', '[m0]format=gbrap,alphaextract[m]']
  for (const [i, size] of sizes.entries()) {
    const isEnd = i === end
    if (i > 0) {
      const small = `[p${i - 1}]scale=${size.width}:${size.height}:flags=area`
      steps.push(isEnd ? `${small}[q${i}]` : `${small},split[p${i}][q${i}]`)
    }
    // Places that are only a little transparent have the right color already.
    const strength = i === 0 ? 16 : SHRINK
    const own = isEnd ? 'format=gbrp' : `format=gbrap,lutrgb=a='min(val*${strength}\\,255)'`
    steps.push(`[q${i}]unpremultiply=inplace=1,${own}[${isEnd ? 'f' : 'o'}${i}]`)
  }
  for (let i = end - 1; i >= 0; i--) {
    const size = sizes[i]!
    steps.push(`[f${i + 1}]scale=${size.width}:${size.height}:flags=bilinear[b${i}]`)
    steps.push(`[b${i}][o${i}]overlay=format=gbrp,format=gbrp[${i === 0 ? 'c' : `f${i}`}]`)
  }
  return steps.join(';')
}

/**
 * Puts a picture in front of black, and below it the same one in front of white. A wrong opacity changes at least one of
 * them, so both together can be compared with a measure for normal videos. `name` is for the parts of the graph.
 */
export const onBoth = (name: string): string =>
  [
    `format=gbrap,split[${name}1][${name}2]`,
    `[${name}1]premultiply=inplace=1,format=gbrp[${name}3]`,
    `[${name}2]negate,premultiply=inplace=1,format=gbrp,negate[${name}4]`,
    // VMAF gives other scores each time for some widths, and never for these.
    `[${name}3][${name}4]vstack,pad='max(64,ceil(iw/32)*32)':ih,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`,
  ].join(';')
