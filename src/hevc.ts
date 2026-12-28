import { boxesIn, withSamples, wrap, type Movie } from './mp4.ts'

/**
 * Safari plays transparent videos when a file has two pictures for each moment: one with the colors,
 * and a gray one that says how opaque each place is. Most builds of ffmpeg cannot write such a file. So
 * this joins two normal videos, in the way that Apple describes.
 * @see https://developer.apple.com/av-foundation/HEVC-Video-with-Alpha-Interoperability-Profile.pdf
 */

/** Reads the bits of a header, with the names and the order of ITU-T H.265. */
class Bits {
  readonly #bits: string
  at = 0

  constructor(bytes: Uint8Array) {
    this.#bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, '0')).join('')
  }

  text(length: number): string {
    if (this.at + length > this.#bits.length) throw new Error('its header is too short')
    this.at += length
    return this.#bits.slice(this.at - length, this.at)
  }

  number(length: number): number {
    return length === 0 ? 0 : Number.parseInt(this.text(length), 2)
  }

  flag(): boolean {
    return this.text(1) === '1'
  }

  /** A number with as many zeros in front as it has bits after the first one. */
  count(): number {
    let zeros = 0
    while (!this.flag()) zeros++
    return 2 ** zeros + this.number(zeros) - 1
  }

  /** The same for numbers that can be negative. */
  signed(): void {
    this.count()
  }

  /** What is between two places. */
  between(start: number, end = this.#bits.length): string {
    return this.#bits.slice(start, end)
  }
}

const number = (value: number, length: number): string => value.toString(2).padStart(length, '0')
const count = (value: number): string => {
  const bits = (value + 1).toString(2)
  return '0'.repeat(bits.length - 1) + bits
}
const ZERO = count(0)
const ONE = count(1)

const bytesOf = (bits: string): Buffer =>
  Buffer.from((bits.match(/.{1,8}/g) ?? []).map((byte) => Number.parseInt(byte.padEnd(8, '0'), 2)))
/** Ends with a one and zeros, as all headers do. */
const closed = (bits: string): Buffer => bytesOf(`${bits}1`)

/** Two zeros and a small number would look like the start of a new part, so there is a 3 between them. */
function escaped(bytes: Buffer): Buffer {
  const out: number[] = []
  let zeros = 0
  for (const byte of bytes) {
    if (zeros >= 2 && byte <= 3) {
      out.push(3)
      zeros = 0
    }
    out.push(byte)
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return Buffer.from(out)
}

function unescaped(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length)
  let [length, zeros] = [0, 0]
  for (const byte of bytes) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    out[length++] = byte
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return out.subarray(0, length)
}

/** Kinds of parts. Those below 32 are pictures, and those from 16 to 23 need no other picture. */
const [KEY_FROM, KEY_TO, REST_FROM, VPS, SPS, PPS, SEI] = [16, 23, 32, 32, 33, 34, 39] as const
/** Pictures that nothing before them can influence. */
const isStart = (kind: number): boolean => kind === 19 || kind === 20
const isKey = (kind: number): boolean => kind >= KEY_FROM && kind <= KEY_TO

/** A part of a video: a picture, or settings for pictures. */
interface Part {
  kind: number
  /** The bytes after the header, as they are in the file. */
  content: Buffer
}

const partOf = (bytes: Buffer): Part => ({ kind: (bytes[0]! >> 1) & 63, content: bytes.subarray(2) })

/** Writes a part. Those of the gray pictures belong to the second layer. */
const written = (kind: number, layer: 0 | 1, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([kind << 1, (layer << 3) | 1]), content])

/** The parts of one moment. Each has its length in front. */
function partsIn(sample: Buffer): Part[] {
  const parts: Part[] = []
  for (let at = 0; at < sample.length;) {
    const end = at + 4 + sample.readUInt32BE(at)
    if (end > sample.length) throw new Error('a picture is not complete')
    parts.push(partOf(sample.subarray(at + 4, end)))
    at = end
  }
  return parts
}

/** Throws when an encoder did something that `join` does not know. */
function expect(isTrue: boolean, what: string): void {
  if (!isTrue) throw new Error(`the encoder wrote ${what}, which is not expected`)
}

/** What the header of a picture depends on. */
interface Sequence {
  /** The name of the profile and the level, which all three kinds of settings repeat. */
  profile: string
  width: number
  height: number
  /** How many pictures a decoder has to keep, as three numbers. */
  kept: [number, number, number]
  orderBits: number
  hasSmoothing: boolean
  hasMotion: boolean
  /** The settings without their number. */
  before: string
  after: string
}

function readSequence(content: Buffer): Sequence {
  const bits = new Bits(unescaped(content))
  expect(bits.number(4) === 0 && bits.number(3) === 0, 'several layers of time')
  bits.flag()
  const profile = bits.text(96)
  const before = bits.between(0, bits.at)
  expect(bits.count() === 0, 'several sequences')
  const start = bits.at
  expect(bits.count() === 1, 'colors for each pixel')
  const [width, height] = [bits.count(), bits.count()]
  if (bits.flag()) for (let i = 0; i < 4; i++) bits.count()
  expect(bits.count() === 0 && bits.count() === 0, 'more than 8 bits')
  const orderBits = bits.count() + 4
  bits.flag()
  const kept: Sequence['kept'] = [bits.count(), bits.count(), bits.count()]
  // The sizes of blocks.
  for (let i = 0; i < 6; i++) bits.count()
  expect(!bits.flag(), 'its own scaling')
  bits.flag()
  const hasSmoothing = bits.flag()
  expect(!bits.flag(), 'raw pixels')
  expect(bits.count() === 0 && !bits.flag(), 'lists of pictures')
  const hasMotion = bits.flag()
  const after = bits.between(start)
  return { profile, width, height, kept, orderBits, hasSmoothing, hasMotion, before, after }
}

interface Settings {
  extraBits: number
  hasEntropyChoice: boolean
  references: [number, number]
  hasColorOffsets: boolean
  hasRows: boolean
  crossesSlices: boolean
  canOverride: boolean
  isSharp: boolean
  after: string
}

function readSettings(content: Buffer): Settings {
  const bits = new Bits(unescaped(content))
  expect(bits.count() === 0 && bits.count() === 0, 'several settings')
  const start = bits.at
  expect(!bits.flag() && !bits.flag(), 'pictures that depend on others')
  const extraBits = bits.number(3)
  bits.flag()
  const hasEntropyChoice = bits.flag()
  const references: Settings['references'] = [bits.count() + 1, bits.count() + 1]
  bits.signed()
  bits.flag()
  bits.flag()
  if (bits.flag()) bits.count()
  bits.signed()
  bits.signed()
  const hasColorOffsets = bits.flag()
  expect(!bits.flag() && !bits.flag(), 'weights for pictures')
  bits.flag()
  expect(!bits.flag(), 'tiles')
  const hasRows = bits.flag()
  const crossesSlices = bits.flag()
  let [canOverride, isSharp] = [false, false]
  if (bits.flag()) {
    canOverride = bits.flag()
    isSharp = bits.flag()
    if (!isSharp) for (let i = 0; i < 2; i++) bits.signed()
  }
  expect(!bits.flag() && !bits.flag(), 'lists of pictures')
  bits.count()
  expect(!bits.flag(), 'more headers')
  const after = bits.between(start)
  return {
    extraBits,
    hasEntropyChoice,
    references,
    hasColorOffsets,
    hasRows,
    crossesSlices,
    canOverride,
    isSharp,
    after,
  }
}

interface Header {
  /** What both layers must have in common: the kind and the place of a picture, and those it needs. */
  place: string
  /** The bits before and after the number of the settings. */
  before: string
  after: string
  /** Where the pixels start, in bytes. */
  end: number
}

/** Longer than any header. */
const HEADER = 4096

function readHeader(kind: number, content: Buffer, sequence: Sequence, settings: Settings): Header {
  const bits = new Bits(unescaped(content.subarray(0, HEADER)))
  expect(bits.flag(), 'several parts for a picture')
  if (isKey(kind)) bits.flag()
  const before = bits.between(0, bits.at)
  expect(bits.count() === 0, 'several settings')
  const start = bits.at
  bits.text(settings.extraBits)
  /** 0 can use two other pictures, 1 one, and 2 none. */
  const type = bits.count()
  let usesMotion = false
  if (!isStart(kind)) {
    bits.text(sequence.orderBits)
    expect(!bits.flag(), 'lists of pictures')
    const pictures = bits.count() + bits.count()
    for (let i = 0; i < pictures; i++) {
      bits.count()
      bits.flag()
    }
    if (sequence.hasMotion) usesMotion = bits.flag()
  }
  const place = `${kind} ${bits.between(start, bits.at)}`
  let isSmooth = false
  if (sequence.hasSmoothing) isSmooth = [bits.flag(), bits.flag()].includes(true)
  if (type < 2) {
    let [first, second] = settings.references
    if (bits.flag()) {
      first = bits.count() + 1
      if (type === 0) second = bits.count() + 1
    }
    if (type === 0) bits.flag()
    if (settings.hasEntropyChoice) bits.flag()
    if (usesMotion) {
      const fromFirst = type === 0 ? bits.flag() : true
      if ((fromFirst ? first : second) > 1) bits.count()
    }
    bits.count()
  }
  bits.signed()
  if (settings.hasColorOffsets) for (let i = 0; i < 2; i++) bits.signed()
  let { isSharp } = settings
  if (settings.canOverride && bits.flag()) {
    isSharp = bits.flag()
    if (!isSharp) for (let i = 0; i < 2; i++) bits.signed()
  }
  if (settings.crossesSlices && (isSmooth || !isSharp)) bits.flag()
  if (settings.hasRows) {
    const rows = bits.count()
    if (rows > 0) bits.text(rows * (bits.count() + 1))
  }
  const after = bits.between(start, bits.at)
  // The header ends with a one, and zeros until the next byte. Anything else means that it was misread.
  const rest = bits.text(8 - (bits.at % 8))
  expect(/^10*$/.test(rest), 'an unknown header')
  return { place, before, after, end: bits.at / 8 }
}

/** A gray picture as a part of the second layer. Its pixels stay the same. */
function moved({ kind, content }: Part, { before, after, end }: Header): Buffer {
  let at = 0
  for (let read = 0; read < end; at++) {
    // The last byte of a header is never zero, so the bytes after it need no other care than before.
    const isExtra = at > 1 && content[at] === 3 && content[at - 1] === 0 && content[at - 2] === 0
    if (!isExtra) read++
  }
  return written(kind, 1, Buffer.concat([escaped(closed(before + ONE + after)), content.subarray(at)]))
}

/** Says that there are two layers, and that the second one is for transparency. */
function videoSettings({ profile, width, height, kept }: Sequence): Buffer {
  const base = [
    // Its number, that the first layer is in the file, one more layer, and no layers of time.
    '0000' + '11' + number(1, 6) + '000' + '1' + '1'.repeat(16),
    profile,
    '1' + kept.map(count).join(''),
    // The last layer, one set of layers, no times, and that more comes.
    number(1, 6) + ZERO + '0' + '1',
  ].join('')
  const extension = [
    // The level.
    profile.slice(-8),
    // The layers differ in the fourth way, which is a second picture for the first one.
    '0' + '0001'.padEnd(16, '0') + '000',
    // The number of the second layer, and that it is for transparency. It does not need the first one.
    '1' + number(1, 6) + '1' + '0000' + '0',
    // One more set with the second layer alone, and nothing about layers of time.
    ONE + '1' + '0' + '0' + '0',
    // Two profiles. The usual output is all layers.
    ONE + ZERO + '00' + '1' + '1',
    // The size and the format of the pictures.
    ZERO + number(width, 16) + number(height, 16) + '1' + '01' + '0000' + '0000' + '0',
    // One reference, and the same order in both layers.
    '1' + '1' + '1',
    // How many pictures a decoder keeps for the second set.
    '0' + kept.map(count).join(''),
    // No dependencies, and nothing else.
    ZERO + '0' + ZERO + '0' + '0',
  ].join('')
  // The extension starts at the next byte.
  return escaped(closed(base.padEnd(Math.ceil(base.length / 8) * 8, '1') + extension))
}

/** Says how to read the gray pictures: 0 is transparent, 255 is opaque, and the colors are not darker. */
function transparency(): Buffer {
  const [kind, bytes] = [165, 4]
  const bits = '0' + '000' + '000' + number(0, 9) + number(255, 9) + '0' + '0'
  return escaped(closed(number(kind, 8) + number(bytes, 8) + `${bits}1`.padEnd(bytes * 8, '0')))
}

/** The settings in front of the pictures, by their kind. */
function settingsIn(config: Buffer): Map<number, Buffer> {
  const found = new Map<number, Buffer>()
  let at = 23
  for (let lists = config[22]!; lists > 0; lists--) {
    const amount = config.readUInt16BE(at + 1)
    at += 3
    for (let i = 0; i < amount; i++) {
      const end = at + 2 + config.readUInt16BE(at)
      const { kind, content } = partOf(config.subarray(at + 2, end))
      expect(!found.has(kind), 'several settings')
      found.set(kind, content)
      at = end
    }
  }
  return found
}

/** Joins the settings of both videos. */
function joinedConfig(config: Buffer, parts: [kind: number, contents: Buffer[]][]): Buffer {
  const lists = parts.map(([kind, contents]) => {
    const start = Buffer.from([0x80 | kind, 0, contents.length])
    const list = contents.map((content, layer) => {
      const part = written(kind, layer as 0 | 1, content)
      const size = Buffer.alloc(2)
      size.writeUInt16BE(part.length)
      return Buffer.concat([size, part])
    })
    return Buffer.concat([start, ...list])
  })
  return Buffer.concat([config.subarray(0, 22), Buffer.from([parts.length]), ...lists])
}

const withSize = (part: Buffer): Buffer => {
  const size = Buffer.alloc(4)
  size.writeUInt32BE(part.length)
  return Buffer.concat([size, part])
}

/**
 * Makes one file for Safari out of two. Both need the same size, and the same kinds of pictures in the
 * same order.
 */
export function joinHevc(color: Movie, gray: Movie): Buffer {
  const read = ({ entry, file }: Movie) => {
    const config = boxesIn(file, entry.content + 78, entry.end)?.find(({ name }) => name === 'hvcC')
    if (entry.name !== 'hvc1' || !config) throw new Error('the encoder did not write HEVC')
    const bytes = file.subarray(config.content, config.end)
    const found = settingsIn(bytes)
    const [sequence, settings] = [found.get(SPS), found.get(PPS)]
    if (!sequence || !settings) throw new Error('the settings of the encoder are missing')
    return { bytes, sequence: readSequence(sequence), settings: readSettings(settings), found }
  }
  const [first, second] = [read(color), read(gray)]
  expect(
    color.samples.length === gray.samples.length &&
      first.sequence.width === second.sequence.width &&
      first.sequence.height === second.sequence.height,
    'two videos that do not fit',
  )
  const samples = color.samples.map((sample, i) => {
    const pictures = partsIn(sample).filter(({ kind }) => kind < REST_FROM)
    const masks = partsIn(gray.samples[i]!).filter(({ kind }) => kind < REST_FROM)
    expect(pictures.length === 1 && masks.length === 1, 'several parts for a picture')
    const [picture, mask] = [pictures[0]!, masks[0]!]
    const header = readHeader(mask.kind, mask.content, second.sequence, second.settings)
    const { place } = readHeader(picture.kind, picture.content, first.sequence, first.settings)
    expect(place === header.place, 'two videos that do not fit')
    return Buffer.concat([withSize(written(picture.kind, 0, picture.content)), withSize(moved(mask, header))])
  })
  const { sequence, settings } = second
  const config = joinedConfig(first.bytes, [
    [VPS, [videoSettings(first.sequence)]],
    [SPS, [first.found.get(SPS)!, escaped(bytesOf(sequence.before + ONE + trimmed(sequence.after)))]],
    [PPS, [first.found.get(PPS)!, escaped(bytesOf(ONE + ONE + trimmed(settings.after)))]],
    [SEI, [transparency()]],
  ])
  return withSamples(color, samples, new Map([['hvcC', wrap('hvcC', [config])]]), 'muxa')
}

/** Without the zeros after the last one, which only fill the last byte. */
const trimmed = (bits: string): string => bits.replace(/0+$/, '')
