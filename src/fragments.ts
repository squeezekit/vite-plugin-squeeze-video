import { boxesIn, listIn, numbers, readMovie, wrap, type Box, type Movie, type Track } from './mp4.ts'

/**
 * When a stream can change its quality, in seconds: each second at the start, and then every four. Chrome
 * and Edge always start with the smallest version and look at the connection after each part, so short
 * first parts get people to a good quality sooner. Always short ones would make the files larger.
 */
const QUICK_PARTS = 4
const PART_SECONDS = 4
const cutAt = (n: number): number => (n < QUICK_PARTS ? n : (n - QUICK_PARTS + 1) * PART_SECONDS)

/** The same for the encoder, where `t` is the time since the first picture. All versions get whole pictures there. */
export const CUTS = `gte(t,if(lt(n_forced,${QUICK_PARTS}),n_forced,(n_forced-${QUICK_PARTS - 1})*${PART_SECONDS}))`

/** Times are whole numbers, and ffmpeg rounds them. This is less than any picture stays. */
const ROUNDING = 0.0005
/** Sound that goes on for longer after the last picture would make the last part too long. */
const LATE_SOUND = 1

/** A picture, or a short piece of sound. */
interface Sample {
  data: Uint8Array
  /** When it is decoded, in units of its track. */
  time: number
  duration: number
  /** How much later it is shown. */
  delay: number
  /** Players can start here. */
  whole: boolean
}

interface Timed {
  id: number
  /** Units per second. */
  scale: number
  samples: Sample[]
  track: Track
}

/** A part of a stream, which is one file. */
export interface Fragment {
  /** When it starts. */
  start: number
  seconds: number
  bytes: number
  /** Joins its content. The parts of a long video together can be larger than the memory. */
  content(): Buffer
}

export interface Fragments {
  /** What players load first. It describes the codecs, and has no pictures. */
  head: Buffer
  parts: Fragment[]
}

const inside = (file: Buffer, box: Box | undefined): Box[] =>
  box ? (boxesIn(file, box.content, box.end) ?? []) : []

/** The boxes with a fixed layout only exist in another version for times that need more than 32 bits. */
function fixed(file: Buffer, box: Box | undefined): number {
  if (!box || file[box.content] !== 0) throw new Error('its index is unusual')
  return box.content
}

/** Where a track starts on the page, from the list that says which part of it players show. */
function startOf(file: Buffer, list: Box | undefined, scale: number, movieScale: number): [number, number] {
  if (!list) return [0, 0]
  const at = fixed(file, list)
  let [empty, skipped, shown] = [0, 0, 0]
  for (let i = 0; i < file.readUInt32BE(at + 4); i++) {
    const [length, from] = [file.readUInt32BE(at + 8 + i * 12), file.readInt32BE(at + 12 + i * 12)]
    if (from < 0) empty += length
    else [skipped, shown] = [from, shown + 1]
  }
  if (shown > 1) throw new Error('its index is unusual')
  return [Math.round((empty * scale) / movieScale), skipped]
}

/** Spreads lists such as "10 pictures with this value, then 5 with that one". */
const spread = (runs: number[]): number[] => {
  const all: number[] = []
  for (let i = 0; i < runs.length; i += 2) for (let n = 0; n < runs[i]!; n++) all.push(runs[i + 1]!)
  return all
}

function readTimes(file: Buffer, track: Track, movieScale: number): Timed {
  const { boxes } = track
  const scale = file.readUInt32BE(fixed(file, boxes.get('mdhd')) + 12)
  const [late, skipped] = startOf(file, boxes.get('elst'), scale, movieScale)
  const durations = spread(listIn(file, boxes.get('stts')!, 2))
  const delays = boxes.has('ctts') ? spread(listIn(file, boxes.get('ctts')!, 2)) : undefined
  const whole = boxes.has('stss') ? new Set(listIn(file, boxes.get('stss')!)) : undefined
  let time = late
  const samples = track.pieces
    .flatMap((piece) => piece.samples)
    .map((data, i): Sample => {
      const duration = durations[i]!
      const sample = {
        data,
        time,
        duration,
        // A list can have negative numbers.
        delay: ((delays?.[i] ?? 0) | 0) - skipped,
        whole: whole?.has(i + 1) ?? true,
      }
      time += duration
      return sample
    })
  return { id: file.readUInt32BE(fixed(file, boxes.get('tkhd')) + 12), scale, samples, track }
}

const shownAt = ({ time, delay }: Sample): number => time + delay

/**
 * A piece of AAC sound without anything in it. The numbers are from ISO 14496-3: one element with
 * no bands, whose loudness is 0, and the end.
 */
function silence(channels: number): Buffer {
  const own = `${'0'.repeat(8)}`
  const window = '0'.repeat(1 + 2 + 1 + 6 + 1)
  const rest = '000'
  const bits =
    channels === 1
      ? `000${'0000'}${own}${window}${rest}111`
      : `001${'0000'}1${window}00${own}${rest}${own}${rest}111`
  const bytes = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0').match(/.{8}/g)!
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)))
}

/** How many channels AAC sound has. The index says 2 for all files. */
function channelsOf(file: Buffer, track: Track): number {
  const list = track.boxes.get('stsd')!
  const [entry] = boxesIn(file, list.content + 8, list.end) ?? []
  const found = entry && boxesIn(file, entry.content + 28, entry.end)?.find(({ name }) => name === 'esds')
  if (!found) throw new Error('its sound is unusual')
  // Descriptions are inside of each other: the stream, the decoder, and its settings.
  let at = found.content + 4
  for (const [tag, skip] of [
    [3, 3],
    [4, 13],
    [5, 0],
  ] as const) {
    if (file[at++] !== tag) throw new Error('its sound is unusual')
    while (file[at++]! & 0x80);
    at += skip
  }
  const settings = file.readUInt32BE(at)
  // Five bits for the kind of AAC, and four for the frequency.
  const channels = (settings >>> 19) & 15
  if (((settings >>> 23) & 15) === 15 || channels < 1 || channels > 2) throw new Error('its sound is unusual')
  return channels
}

/**
 * Sound from the first to the last picture. Safari stops a stream where its sound ends, so silence fills
 * the rest. Encoders add a little at the start that nobody should hear, and streams cannot say that.
 */
function fillSound(file: Buffer, sound: Timed, seconds: number): Timed {
  const { scale, track } = sound
  const samples = sound.samples
    .filter((sample) => shownAt(sample) >= 0)
    .map((sample) => ({ ...sample, time: shownAt(sample), delay: 0 }))
  const last = samples.at(-1)
  if (!last) throw new Error('its sound is empty')
  const end = seconds * scale
  const heard = last.time + last.duration
  if (heard > end + LATE_SOUND * scale) throw new Error('its sound is longer than its pictures')
  const duration = Math.max(...samples.slice(0, 50).map((sample) => sample.duration))
  const before = Math.floor(samples[0]!.time / duration)
  const after = Math.max(0, Math.ceil((end - heard) / duration))
  if (before + after === 0) return { ...sound, samples }
  const data = silence(channelsOf(file, track))
  const quiet = (from: number, count: number): Sample[] =>
    Array.from({ length: count }, (_, i) => ({
      data,
      time: from + i * duration,
      duration,
      delay: 0,
      whole: true,
    }))
  const start = samples[0]!.time - before * duration
  return { ...sound, samples: [...quiet(start, before), ...samples, ...quiet(heard, after)] }
}

/** Numbers with a length of 64 bits. */
const long = (value: number): Buffer => numbers([Math.floor(value / 2 ** 32), value % 2 ** 32])

/** What each picture or piece of sound says about itself: its length, its size, and more for pictures. */
const LENGTHS = 0x000301
const PICTURES = 0x01000f01
const HAS_BASE = 0x020000
const WHOLE = 0x02000000
const NEEDS_OTHERS = 0x01010000

function writeFragment(
  number: number,
  tracks: { timed: Timed; isVideo: boolean; samples: Sample[] }[],
): Buffer {
  const used = tracks.filter(({ samples }) => samples.length > 0)
  const moof = (offsets: number[]): Buffer =>
    wrap('moof', [
      wrap('mfhd', [numbers([0, number])]),
      ...used.map(({ timed, isVideo, samples }, i) =>
        wrap('traf', [
          wrap('tfhd', [numbers([HAS_BASE, timed.id])]),
          wrap('tfdt', [numbers([0x01000000]), long(samples[0]!.time)]),
          wrap('trun', [
            numbers([isVideo ? PICTURES : LENGTHS, samples.length, offsets[i] ?? 0]),
            numbers(
              samples.flatMap(({ duration, data, whole, delay }) =>
                isVideo
                  ? // A picture can also be shown earlier. Negative numbers count down from the largest one.
                    [duration, data.length, whole ? WHOLE : NEEDS_OTHERS, delay >>> 0]
                  : [duration, data.length],
              ),
            ),
          ]),
        ]),
      ),
    ])
  // The places are counted from the start of this file, and the data comes after a header.
  let at = moof([]).length + 8
  const offsets = used.map(({ samples }) => {
    const offset = at
    at += samples.reduce((sum, { data }) => sum + data.length, 0)
    return offset
  })
  const data = used.flatMap(({ samples }) => samples.map((sample) => sample.data))
  return Buffer.concat([moof(offsets), wrap('mdat', data)])
}

/** Copies a box, with 0 for the length of the video. Nobody knows it from the start of a stream. */
function withoutLength(file: Buffer, box: Box, at: number): Buffer {
  const copy = Buffer.from(file.subarray(box.start, box.end))
  copy.writeUInt32BE(0, 8 + at)
  return copy
}

function writeHead({ file }: Movie, tracks: Timed[]): Buffer {
  const index = boxesIn(file, 0, file.length)!.find(({ name }) => name === 'moov')
  const movie = inside(file, index).find(({ name }) => name === 'mvhd')!
  const empty = (name: string, count: number): Buffer =>
    wrap(name, [numbers(Array.from({ length: count }, () => 0))])
  const writeTrack = ({ track }: Timed): Buffer => {
    const { boxes } = track
    const copy = (box: Box | undefined): Uint8Array[] => (box ? [file.subarray(box.start, box.end)] : [])
    const media = [boxes.get('vmhd'), boxes.get('smhd'), boxes.get('dinf')]
    return wrap('trak', [
      withoutLength(file, boxes.get('tkhd')!, 20),
      wrap('mdia', [
        withoutLength(file, boxes.get('mdhd')!, 16),
        ...copy(boxes.get('hdlr')),
        wrap('minf', [
          ...media.flatMap(copy),
          wrap('stbl', [
            ...copy(boxes.get('stsd')),
            empty('stts', 2),
            empty('stsc', 2),
            empty('stsz', 3),
            empty('stco', 2),
          ]),
        ]),
      ]),
    ])
  }
  return Buffer.concat([
    wrap('ftyp', [Buffer.from('iso6\0\0\x02\0iso6cmfcmp41', 'latin1')]),
    wrap('moov', [
      withoutLength(file, movie, 16),
      ...tracks.map(writeTrack),
      wrap(
        'mvex',
        tracks.map(({ id }) => wrap('trex', [numbers([0, id, 1, 0, 0, 0])])),
      ),
    ]),
  ])
}

/**
 * Cuts a video that ffmpeg wrote with `CUTS` into the parts of a stream (fragmented MP4). The pictures
 * stay exactly the same. ffmpeg could do this too, but a build with a full cache needs no ffmpeg.
 */
export function cutMovie(file: Buffer): Fragments {
  const movie = readMovie(file)
  const index = boxesIn(file, 0, file.length)!.find(({ name }) => name === 'moov')
  const header = inside(file, index).find(({ name }) => name === 'mvhd')
  const movieScale = file.readUInt32BE(fixed(file, header) + 12)
  const [video, heard] = movie.tracks.map((track) => readTimes(file, track, movieScale)) as [Timed, Timed?]

  const { samples: pictures, scale } = video
  const end = pictures.reduce((most, one) => Math.max(most, shownAt(one) + one.duration), 0) / scale
  const [first] = pictures
  if (!first) throw new Error('it has no pictures')
  const begin = shownAt(first)
  // Safari counts from the first picture. When the sound starts earlier, this one is there from the start.
  first.duration += begin
  first.time -= begin
  const starts = [0]
  for (const [i, picture] of pictures.entries()) {
    const time = (shownAt(picture) - begin) / scale
    const isNext = time >= cutAt(starts.length) - ROUNDING
    if (i > 0 && picture.whole && isNext) starts.push(i)
  }
  const sound = heard && fillSound(file, heard, end)
  const times = starts.map((at) => shownAt(pictures[at]!) / scale)
  const parts = starts.map((from, i): Fragment => {
    const [start, next] = [times[i]!, times[i + 1] ?? Infinity]
    const tracks = [{ timed: video, isVideo: true, samples: pictures.slice(from, starts[i + 1]) }]
    if (sound) {
      const own = sound.samples.filter(({ time }) => time / sound.scale >= start && time / sound.scale < next)
      tracks.push({ timed: sound, isVideo: false, samples: own })
    }
    const content = (): Buffer => writeFragment(i + 1, tracks)
    return { start, seconds: Math.min(next, end) - start, bytes: sizeOf(tracks), content }
  })
  return { head: writeHead(movie, sound ? [video, sound] : [video]), parts }
}

/** The size of a part, without joining it. */
function sizeOf(tracks: { isVideo: boolean; samples: Sample[] }[]): number {
  let bytes = 8 + 16 + 8
  for (const { isVideo, samples } of tracks) {
    if (samples.length === 0) continue
    bytes += 8 + 16 + 20 + 20 + samples.length * (isVideo ? 16 : 8)
    for (const { data } of samples) bytes += data.length
  }
  return bytes
}
