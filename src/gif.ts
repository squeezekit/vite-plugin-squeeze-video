/** Raise this when a GIF gives another video than before. All other videos stay in the cache. */
export const GIF_VERSION = 1

/** What browsers make of a GIF. ffmpeg does some of it in another way. */
export interface Gif {
  width: number
  height: number
  /** How long browsers show each picture, in hundredths of a second. */
  times: number[]
  /** The page shines through a place that no picture covers, or that a picture cleared. */
  open: boolean
  /** ffmpeg paints a color in such a place. */
  painted: boolean
}

/** What the plan and the encoder have to know about the pictures of a GIF. */
export interface Pictures {
  count: number
  /** How long one of them stays on average, and how long the last one does, in seconds. */
  usual: number
  last: number
  /** All of them stay for about the same time. */
  even: boolean
}

/** Browsers show pictures with a shorter time than this for `USUAL`, both in hundredths of a second. */
const SHORTEST = 2
const USUAL = 10

const EXTENSION = 0x21
const CONTROL = 0xf9
const PICTURE = 0x2c

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** The place of a picture, and what happens to it before the next one comes. */
interface Area extends Box {
  /** It is removed again, and leaves nothing behind. */
  clears: boolean
  /** ffmpeg paints a color there instead. */
  leavesColor: boolean
}

const covers = (one: Box, other: Box): boolean =>
  one.left <= other.left && one.top <= other.top && one.right >= other.right && one.bottom >= other.bottom

/** The size of a list of colors, when the flags say that there is one. */
const colorsSize = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)

/**
 * Reads the parts of a GIF without its pixels. `onDelay` gets the place of each time in the file.
 * ffmpeg fills places without a picture with a color, and browsers show the page there.
 */
function read(file: Buffer, onDelay: (at: number) => void = () => {}): Gif {
  if (!/^GIF8[79]a$/.test(file.toString('latin1', 0, 6))) throw new Error('it is not a GIF file')
  const [width, height] = [file.readUInt16LE(6), file.readUInt16LE(8)]
  const canvas = { left: 0, top: 0, right: width, bottom: height }
  const times: number[] = []
  let [open, painted] = [false, false]
  let last: Area | undefined
  /** The first picture has transparent pixels, which decides what ffmpeg paints before it. */
  let startsWithHoles = false
  /** Something from an earlier picture is still there. */
  let isPainted = false
  let control = { delay: 0, disposal: 0, hasHoles: false }

  let at = 13 + colorsSize(file[10]!)
  /** Goes to the end of a list of blocks. */
  const skipBlocks = (): void => {
    while (file[at]) at += file[at]! + 1
    if (at >= file.length) throw new Error('its end is missing')
    at++
  }
  // Many programs forget the byte for the end, and nobody notices.
  while (at < file.length && (file[at] === EXTENSION || file[at] === PICTURE)) {
    if (file[at] === EXTENSION) {
      if (file[at + 1] === CONTROL && file[at + 2] === 4 && at + 8 <= file.length) {
        const flags = file[at + 3]!
        onDelay(at + 4)
        control = {
          delay: file.readUInt16LE(at + 4),
          disposal: (flags >> 2) & 7,
          hasHoles: (flags & 1) === 1,
        }
      }
      at += 2
      skipBlocks()
      continue
    }
    if (at + 10 > file.length) throw new Error('its end is missing')
    const [left, top] = [file.readUInt16LE(at + 1), file.readUInt16LE(at + 3)]
    const [right, bottom] = [left + file.readUInt16LE(at + 5), top + file.readUInt16LE(at + 7)]
    const { delay, disposal, hasHoles } = control
    const area = { left, top, right, bottom }
    if (!last) {
      // Browsers make the whole GIF larger then, and ffmpeg cuts the picture.
      if (right - left > width || bottom - top > height) throw new Error('its first picture is too large')
      open = !covers(area, canvas)
      painted = open && !hasHoles
      startsWithHoles = hasHoles
    } else if (last.clears) {
      const isLeft = !covers(area, last)
      open ||= isLeft || (hasHoles && last.leavesColor)
      painted ||= last.leavesColor && (isLeft || hasHoles)
    }
    if (disposal < 2) isPainted = true
    times.push(delay < SHORTEST ? USUAL : delay)
    // The third way goes back to what was there before, which can be nothing.
    const clears = disposal === 2 || (disposal === 3 && !isPainted)
    last = { ...area, clears, leavesColor: disposal === 2 ? !hasHoles : !startsWithHoles }
    control = { delay: 0, disposal: 0, hasHoles: false }
    // The pixels start after a byte with the size of their codes.
    at += 11 + colorsSize(file[at + 9]!)
    skipBlocks()
  }
  if (times.length === 0) throw new Error('it has no picture')
  return { width, height, times, open, painted }
}

export const readGif = (file: Buffer): Gif => read(file)

/** Copies a GIF, with the times that browsers use. ffmpeg would show some pictures ten times as fast. */
export function withBrowserTimes(file: Buffer): Buffer {
  const copy = Buffer.from(file)
  read(file, (at) => {
    if (copy.readUInt16LE(at) < SHORTEST) copy.writeUInt16LE(USUAL, at)
  })
  return copy
}

export function picturesOf({ times }: Gif): Pictures {
  // Times are whole numbers, so 15 pictures per second alternate between 6 and 7.
  const [shortest, longest] = times.reduce(
    ([low, high], time) => [Math.min(low, time), Math.max(high, time)],
    [Infinity, 0],
  )
  const usual = Math.round((times.reduce((sum, time) => sum + time, 0) / times.length) * 10) / 1000
  return { count: times.length, usual, last: times.at(-1)! / 100, even: longest - shortest <= 1 }
}
