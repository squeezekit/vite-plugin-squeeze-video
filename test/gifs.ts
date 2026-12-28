import type { Color } from './videos.ts'

export interface GifPicture {
  /** The number of a color, or a function that returns it for a place on the canvas. */
  pixel: number | ((x: number, y: number) => number)
  left?: number
  top?: number
  width?: number
  height?: number
  /** In hundredths of a second. */
  delay?: number
  /** What happens to the picture before the next one: 2 clears it, 3 goes back to what was there. */
  disposal?: number
  /** The number of the color that is transparent. */
  transparent?: number
}

export interface GifRequest {
  width?: number
  height?: number
  pictures: GifPicture[]
}

export const [RED, GREEN, BLUE, WHITE, BLACK, NOTHING] = [0, 1, 2, 3, 4, 5]
const COLORS: Color[] = [
  [255, 0, 0],
  [0, 160, 0],
  [0, 0, 255],
  [255, 255, 255],
  [0, 0, 0],
  [255, 0, 255],
  [255, 255, 0],
  [128, 128, 128],
]

const word = (value: number): number[] => [value & 255, value >> 8]

/** The pixels as LZW codes of nine bits, which never use the table and so do not get smaller. */
function codes(pixels: number[]): number[] {
  const bytes: number[] = []
  let [held, bits] = [0, 0]
  const put = (code: number): void => {
    held |= code << bits
    for (bits += 9; bits >= 8; bits -= 8) {
      bytes.push(held & 255)
      held >>= 8
    }
  }
  for (const [i, pixel] of pixels.entries()) {
    // Starts again before the codes would need ten bits.
    if (i % 250 === 0) put(256)
    put(pixel)
  }
  put(257)
  if (bits > 0) bytes.push(held & 255)
  return bytes
}

/** Writes a GIF from its parts, also in ways that ffmpeg never would. */
export function gif({ width = 96, height = 64, pictures }: GifRequest): Buffer {
  // The background is yellow, which no browser shows.
  const out = [...Buffer.from('GIF89a'), ...word(width), ...word(height), 0xf2, 6, 0, ...COLORS.flat()]
  out.push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0)
  for (const picture of pictures) {
    const { left = 0, top = 0, delay = 10, disposal = 0, transparent, pixel } = picture
    const [columns, rows] = [picture.width ?? width, picture.height ?? height]
    const flags = (disposal << 2) | (transparent === undefined ? 0 : 1)
    out.push(0x21, 0xf9, 4, flags, ...word(delay), transparent ?? 0, 0)
    out.push(0x2c, ...[left, top, columns, rows].flatMap(word), 0, 8)
    const pixels = Array.from({ length: columns * rows }, (_, i) =>
      typeof pixel === 'number' ? pixel : pixel(left + (i % columns), top + Math.floor(i / columns)),
    )
    const bytes = codes(pixels)
    for (let i = 0; i < bytes.length; i += 255) {
      const part = bytes.slice(i, i + 255)
      out.push(part.length, ...part)
    }
    out.push(0)
  }
  return Buffer.from([...out, 0x3b])
}

/** A blue bar that moves over white. */
export const moving = (delays: number[], size: { width?: number; height?: number } = {}): Buffer =>
  gif({
    ...size,
    pictures: delays.map((delay, i) => ({
      delay,
      pixel: (x) => (x >= i * 8 && x < i * 8 + 8 ? BLUE : WHITE),
    })),
  })

/** ffmpeg fills the space around these pictures with yellow, and browsers show the page there. */
export const painted: Buffer = gif({
  pictures: [RED, GREEN].map((pixel) => ({ pixel, disposal: 2, left: 8, top: 8, width: 40, height: 40 })),
})
