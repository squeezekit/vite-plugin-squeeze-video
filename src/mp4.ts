/** A part of an MP4 or QuickTime file. It has a size, a name and content, which can be more boxes. */
export interface Box {
  name: string
  start: number
  /** Where the content starts, after the size and the name. */
  content: number
  end: number
}

/** Boxes that contain other boxes. */
const FOLDERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts'])
/** Titles, places, the name of the camera and similar things. */
const NOTES = new Set(['udta', 'meta'])
/** Notes up to this size only say which program wrote the file. */
const SMALL_NOTES = 1024
/** Where a video was recorded. Phones write it into every file. */
const PLACE = /\xa9xyz|loci|ISO6709/

export function boxesIn(file: Buffer, from: number, to: number): Box[] | undefined {
  const boxes: Box[] = []
  let at = from
  while (at + 8 <= to) {
    let size = file.readUInt32BE(at)
    let content = at + 8
    if (size === 1) {
      if (at + 16 > to) return undefined
      size = Number(file.readBigUInt64BE(at + 8))
      content = at + 16
    } else if (size === 0) size = to - at
    if (size < content - at || at + size > to) return undefined
    boxes.push({ name: file.toString('latin1', at + 4, at + 8), start: at, content, end: at + size })
    at += size
  }
  // QuickTime ends some lists with four zeros.
  return boxes
}

/** Writes a box. */
export function wrap(name: string, parts: Uint8Array[]): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + parts.reduce((sum, part) => sum + part.length, 0))
  header.write(name, 4, 'latin1')
  return Buffer.concat([header, ...parts])
}

/** Copies the index without its notes. */
function withoutNotes(file: Buffer, box: Box): Buffer {
  const parts = (boxesIn(file, box.content, box.end) ?? [])
    .filter(({ name }) => !NOTES.has(name))
    .map((inner) =>
      inner.name === 'trak' ? withoutNotes(file, inner) : file.subarray(inner.start, inner.end),
    )
  return wrap(box.name, parts)
}

/** Calls `visit` for all boxes in the index. */
function walk(file: Buffer, from: number, to: number, visit: (box: Box) => void): void {
  for (const box of boxesIn(file, from, to) ?? []) {
    visit(box)
    if (FOLDERS.has(box.name)) walk(file, box.content, box.end, visit)
  }
}

/** All boxes with a name in a file that starts with its index. */
export function findBoxes(file: Buffer, wanted: string): Box[] {
  const found: Box[] = []
  walk(file, 0, file.length, (box) => void (box.name === wanted && found.push(box)))
  return found
}

/**
 * ffmpeg writes a list of pictures that players may leave out. In AV1 files it is wrong, because
 * some of them come together with hidden pictures that later ones need. Safari and QuickTime leave them
 * out when somebody jumps, and then show the same picture until the end. The list is only a hint, so
 * this turns it into empty space.
 */
export function repairAv1(file: Buffer): Buffer {
  let repaired = file
  const index = boxesIn(file, 0, file.length)?.find(({ name }) => name === 'moov')
  for (const at of index ? wrongLists(file, index) : []) {
    if (repaired === file) repaired = Buffer.from(file)
    repaired.write('free', at + 4, 'latin1')
  }
  return repaired
}

/** Where these lists are in tracks with AV1. */
function wrongLists(file: Buffer, index: Box): number[] {
  const lists: number[] = []
  let isAv1 = false
  walk(file, index.content, index.end, ({ name, start, content }) => {
    // The name of the codec is in the first entry, after a version and two sizes.
    if (name === 'stsd') isAv1 = file.toString('latin1', content + 12, content + 16) === 'av01'
    if (name === 'sdtp' && isAv1) lists.push(start)
  })
  return lists
}

/**
 * Moves the index of a video to the front, so that browsers can play it while it still loads.
 * Many programs write it at the end. Notes such as the place of the recording are removed, and AV1
 * files are repaired. The pictures and the sound stay exactly the same. Returns nothing when there is nothing to do, or
 * when the file is not understood.
 */
export function cleanMp4(file: Buffer): Buffer | undefined {
  const repaired = repairAv1(file)
  return moveIndex(repaired) ?? (repaired === file ? undefined : repaired)
}

function moveIndex(file: Buffer): Buffer | undefined {
  const boxes = boxesIn(file, 0, file.length)
  const index = boxes?.find(({ name }) => name === 'moov')
  const first = boxes?.[0]
  if (!boxes || !index || !first) return undefined
  // These files have several indexes, or one that is compressed or encrypted.
  if (boxes.some(({ name }) => name === 'moof' || name === 'sidx')) return undefined
  const names = new Set<string>()
  walk(file, index.content, index.end, ({ name }) => names.add(name))
  if (names.has('cmov') || names.has('saio') || !names.has('stbl')) return undefined

  const own = withoutNotes(file, index)
  const notes = index.end - index.start - own.length
  const data = boxes.find(({ name }) => name === 'mdat')
  const isFirst = data !== undefined && index.start < data.start
  const hasPlace = notes > 0 && PLACE.test(file.toString('latin1', index.start, index.end))
  if (isFirst && notes <= SMALL_NOTES && !hasPlace) return undefined

  // Where each part of the file is afterwards. Empty space has no use anymore.
  const kept = boxes.filter(({ name }) => !['moov', 'free', 'skip', 'wide'].includes(name))
  const isType = first.name === 'ftyp'
  let at = own.length + (isType ? first.end : 0)
  const moved = kept
    .filter((box) => !(isType && box === first))
    .map((box) => {
      const by = at - box.start
      at += box.end - box.start
      return { ...box, by }
    })
  const shift = (offset: number): number | undefined => {
    const box = moved.find(({ start, end }) => offset >= start && offset < end)
    return box && offset + box.by
  }

  // The index says where the pictures are, counted from the start of the file.
  let understood = true
  walk(own, 8, own.length, ({ name, content, end }) => {
    if (name !== 'stco' && name !== 'co64') return
    const wide = name === 'co64'
    const count = own.readUInt32BE(content + 4)
    const step = wide ? 8 : 4
    if (content + 8 + count * step > end) return void (understood = false)
    for (let i = 0; i < count; i++) {
      const place = content + 8 + i * step
      const offset = shift(wide ? Number(own.readBigUInt64BE(place)) : own.readUInt32BE(place))
      if (offset === undefined || (!wide && offset > 0xffffffff)) return void (understood = false)
      if (wide) own.writeBigUInt64BE(BigInt(offset), place)
      else own.writeUInt32BE(offset, place)
    }
  })
  if (!understood) return undefined
  return Buffer.concat([
    ...(isType ? [file.subarray(first.start, first.end)] : []),
    own,
    ...moved.map(({ start, end }) => file.subarray(start, end)),
  ])
}

const hex = (value: number): string => value.toString(16).padStart(2, '0').toUpperCase()
const two = (value: number): string => String(value).padStart(2, '0')

/**
 * The `type` of a file that ffmpeg wrote, such as `video/mp4; codecs="av01.0.08M.10, mp4a.40.2"`.
 * Browsers read it before they load anything. Safari plays AV1 only on some devices, and
 * takes the next file when the type says that it is AV1.
 */
export function typeOf(file: Buffer): string {
  const codecs: string[] = []
  const index = boxesIn(file, 0, file.length)?.find(({ name }) => name === 'moov')
  if (index) {
    walk(file, index.content, index.end, ({ name, content, end }) => {
      if (name !== 'stsd') return
      const [entry] = boxesIn(file, content + 8, end) ?? []
      // The fixed part of an entry has 78 bytes for a picture. More boxes come after it.
      const inner = (wanted: string): number | undefined =>
        entry && boxesIn(file, entry.content + 78, entry.end)?.find((box) => box.name === wanted)?.content
      if (entry?.name === 'av01') {
        const at = inner('av1C')
        if (at === undefined) return
        const [levels, depth] = [file[at + 1]!, file[at + 2]!]
        const bits = depth & 0x40 ? (depth & 0x20 ? 12 : 10) : 8
        codecs.push(`av01.${levels >> 5}.${two(levels & 31)}${depth & 0x80 ? 'H' : 'M'}.${two(bits)}`)
      } else if (entry?.name === 'avc1') {
        const at = inner('avcC')
        if (at !== undefined) codecs.push(`avc1.${[1, 2, 3].map((i) => hex(file[at + i]!)).join('')}`)
      } else if (entry?.name === 'mp4a') codecs.push('mp4a.40.2')
    })
  }
  return codecs.length > 0 ? `video/mp4; codecs="${codecs.join(', ')}"` : 'video/mp4'
}

export const numbers = (values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4)
  for (const [i, value] of values.entries()) bytes.writeUInt32BE(value, i * 4)
  return bytes
}

/** A list in the index of a file that ffmpeg wrote. It starts with a version and its length. */
export const listIn = (file: Buffer, { content }: Box, columns = 1): number[] =>
  Array.from({ length: file.readUInt32BE(content + 4) * columns }, (_, i) =>
    file.readUInt32BE(content + 8 + i * 4),
  )

/** The pieces of a track, which take turns with those of other tracks. */
export interface Track {
  /** All boxes in the index of the track, by their name. */
  boxes: Map<string, Box>
  pieces: { offset: number; samples: Buffer[] }[]
}

/** A file with one video, and maybe sound. */
export interface Movie {
  file: Buffer
  /** The box that describes the codec. */
  entry: Box
  /** The data of each picture, in the order of the file. */
  samples: Buffer[]
  tracks: Track[]
}

function readTrack(file: Buffer, track: Box): Track {
  const boxes = new Map<string, Box>()
  walk(file, track.content, track.end, (box) => boxes.set(box.name, box))
  const [sizes, chunks, offsets] = ['stsz', 'stsc', 'stco'].map((name) => boxes.get(name))
  if (!sizes || !chunks || !offsets) throw new Error('its index is incomplete')
  // Samples of the same size have no list.
  const [same, count] = [file.readUInt32BE(sizes.content + 4), file.readUInt32BE(sizes.content + 8)]
  const sizeOf = (i: number): number => same || file.readUInt32BE(sizes.content + 12 + i * 4)
  // Each entry counts for all pieces until the next one: its first piece, and how many samples are in one.
  const runs = listIn(file, chunks, 3)
  let [run, next] = [0, 0]
  const pieces = listIn(file, offsets).map((offset, i) => {
    if (runs[run + 3] === i + 1) run += 3
    const samples: Buffer[] = []
    for (let at = offset, left = runs[run + 1]!; left > 0 && next < count; left--, next++) {
      samples.push(file.subarray(at, at + sizeOf(next)))
      at += sizeOf(next)
    }
    return { offset, samples }
  })
  return { boxes, pieces }
}

/** Reads a file that ffmpeg wrote. */
export function readMovie(file: Buffer): Movie {
  const index = boxesIn(file, 0, file.length)?.find(({ name }) => name === 'moov')
  const tracks = (index ? (boxesIn(file, index.content, index.end) ?? []) : [])
    .filter(({ name }) => name === 'trak')
    .map((track) => readTrack(file, track))
  const [video] = tracks
  const list = video?.boxes.get('stsd')
  const entry = list && boxesIn(file, list.content + 8, list.end)?.[0]
  if (!video || !entry) throw new Error('its index is incomplete')
  return { file, entry, samples: video.pieces.flatMap(({ samples }) => samples), tracks }
}

/** How many bytes come before the boxes in the description of a video. */
const ENTRY = 78

/**
 * Writes a file with other data for each picture. `described` has new boxes for the description of the
 * codec, and `brand` says what kind of file it is.
 */
export function withSamples(
  { file, entry, tracks }: Movie,
  samples: Buffer[],
  described: Map<string, Buffer>,
  brand: string,
): Buffer {
  let used = 0
  const [video] = tracks
  // The pieces stay in their order, so that the sound is still next to its pictures.
  const pieces = tracks
    .flatMap((track) => track.pieces.map(({ offset, samples: own }) => ({ track, offset, own })))
    .toSorted((a, b) => a.offset - b.offset)
    .map(({ track, own }) => {
      const parts = track === video ? samples.slice(used, (used += own.length)) : own
      return { track, bytes: Buffer.concat(parts) }
    })
  const description = wrap(entry.name, [
    file.subarray(entry.content, entry.content + ENTRY),
    ...(boxesIn(file, entry.content + ENTRY, entry.end) ?? []).map(
      ({ name, start, end }) => described.get(name) ?? file.subarray(start, end),
    ),
  ])
  const top = boxesIn(file, 0, file.length)!
  const [type, index] = ['ftyp', 'moov'].map((wanted) => top.find(({ name }) => name === wanted)!)
  const start = wrap('ftyp', [file.subarray(type!.content, type!.end), Buffer.from(brand, 'latin1')])

  const inner = (box: Box): Box[] => boxesIn(file, box.content, box.end) ?? []
  /** The index, when the data starts at a place in the file. */
  const indexFor = (from: number): Buffer => {
    const offsets = new Map<Track, number[]>(tracks.map((track) => [track, []]))
    let at = from
    for (const { track, bytes } of pieces) {
      offsets.get(track)!.push(at)
      at += bytes.length
    }
    const copy = (box: Box, track: Track): Buffer => {
      const { name, content } = box
      if (FOLDERS.has(name)) {
        return wrap(
          name,
          inner(box).map((one) => copy(one, track)),
        )
      }
      const places = offsets.get(track)!
      if (name === 'stco') return wrap(name, [numbers([0, places.length, ...places])])
      if (track === video && name === 'stsd') {
        return wrap(name, [file.subarray(content, content + 8), description])
      }
      if (track === video && name === 'stsz') {
        return wrap(name, [numbers([0, 0, samples.length, ...samples.map(({ length }) => length)])])
      }
      return file.subarray(box.start, box.end)
    }
    let next = 0
    const boxes = inner(index!).map((box) =>
      box.name === 'trak' ? copy(box, tracks[next++]!) : file.subarray(box.start, box.end),
    )
    return wrap('moov', boxes)
  }
  const before = start.length + indexFor(0).length + 8
  return Buffer.concat([
    start,
    indexFor(before),
    wrap(
      'mdat',
      pieces.map(({ bytes }) => bytes),
    ),
  ])
}
