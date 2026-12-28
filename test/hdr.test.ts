import { findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { analyze } from '../src/analyze.ts'
import { encode } from '../src/encode.ts'
import { rollOff, tableFor, toNormal } from '../src/hdr.ts'
import { cannotPaint, lookOf, planJob, reasonToKeep } from '../src/plan.ts'
import { createPoster } from '../src/poster.ts'
import { chooseQuality } from '../src/search.ts'
import { TMP, ffmpeg as run } from './helpers.ts'
import { about, hdrVideo, lightOf, notes, saved, toSignal, video, withDolby, type Color } from './videos.ts'

let ffmpeg: Ffmpeg
beforeAll(async () => {
  ffmpeg = (await findFfmpeg({ root: TMP }))!
})
const SETTINGS = { effort: 'fast', sound: 'auto' } as const
const SIGNALS = ['hlg', 'pq'] as const
const inBytes = (color: Color): Color => color.map((value) => value * 255) as Color
const furthest = (a: ArrayLike<number>, b: ArrayLike<number>): number =>
  Math.max(...Array.from(a, (value, i) => Math.abs(value - b[i]!)))

describe.each(SIGNALS)('the table for %s', (signal) => {
  const normal = (nits: Color): Color => inBytes(toNormal(toSignal(nits, signal), signal))

  it('keeps gray neutral, and never gets darker when the light gets brighter', () => {
    let before = 0
    for (let i = 0; i <= 1000; i++) {
      const [red, green, blue] = toNormal([i / 1000, i / 1000, i / 1000], signal)
      expect(Math.max(Math.abs(red - green), Math.abs(blue - green))).toBeLessThan(1e-6)
      expect(green).toBeGreaterThanOrEqual(before)
      before = green
    }
    expect(before).toBeCloseTo(1, 6)
  })

  it('makes white paper almost white, and leaves room for brighter light', () => {
    expect(normal([203, 203, 203])[0]).toBeCloseTo(230.4, 0)
    expect(normal([500, 500, 500])[0]).toBeGreaterThan(245)
    expect(normal([500, 500, 500])[0]).toBeLessThan(254)
    expect(normal([1000, 1000, 1000])[0]).toBeCloseTo(255, 1)
    // The number for white paper in both signals, from ITU-R BT.2408.
    const paper = signal === 'hlg' ? 0.75 : 0.58
    expect(toNormal([paper, paper, paper], signal)[0] * 255).toBeCloseTo(230, -1)
  })

  it('does not change colors that a normal screen shows', () => {
    const skin: Color[] = [
      [180, 130, 100],
      [141, 85, 54],
      [92, 58, 42],
    ]
    for (const color of [...skin, [60, 90, 160], [90, 120, 50], [128, 128, 128]] as Color[]) {
      expect(furthest(normal(lightOf(color)), color)).toBeLessThan(0.1)
    }
  })

  it('makes strong colors weaker, but different ones stay different', () => {
    // From the strongest green of normal screens to the one of newer phones.
    const [start, end] = [lightOf([0, 170, 0]), [15, 71, 1.3]]
    const greens = [0, 0.25, 0.5, 0.75, 1].map((share) =>
      normal(start.map((value, i) => value + (end[i]! - value) * share) as Color),
    )
    for (const [i, color] of greens.entries()) {
      expect(color[1]).toBe(Math.max(...color))
      expect(color[0]).toBeLessThan(i > 0 ? greens[i - 1]![0] : 70)
    }
    // Orange light does not become yellow when it is too bright for the screen.
    const ratios = [50, 200, 800].map((nits) => {
      const linear = normal([nits, nits * 0.6, nits * 0.3]).map((value) => (value / 255) ** 2.4)
      return (linear[0]! - linear[1]!) / (linear[0]! - linear[2]!)
    })
    for (const ratio of ratios) expect(ratio).toBeCloseTo(ratios[0]!, 2)
  })
})

it('writes tables that ffmpeg reads, with red first', () => {
  const [size, ...lines] = tableFor('hlg').trimEnd().split('\n')
  expect(size).toBe('LUT_3D_SIZE 65')
  expect(lines).toHaveLength(65 ** 3)
  expect(lines[0]).toBe('0.000000 0.000000 0.000000')
  expect(lines[32]).toBe(
    toNormal([0.5, 0, 0], 'hlg')
      .map((value) => value.toFixed(6))
      .join(' '),
  )
  expect(lines.at(-1)).toBe('1.000000 1.000000 1.000000')
  expect(rollOff(50)).toBe(50)
})

const SKIN: Color = [180, 130, 100]
const RED: Color = [170, 30, 30]
/** A gray ramp, and three areas below it: white paper, skin and red. */
const chart =
  (signal: 'hlg' | 'pq') =>
  (x: number, y: number): Color => {
    if (y < 0.5) return [x, x, x]
    if (x < 0.33) return toSignal([203, 203, 203], signal)
    return toSignal(lightOf(x < 0.66 ? SKIN : RED), signal)
  }
/** The pixels of the first picture, as browsers show a file that says BT.709. */
const pixels = async (file: string) => {
  const filters = 'scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int,format=rgb24'
  const data = run(['-i', file, '-frames:v', '1', '-vf', filters, '-f', 'rawvideo', 'pipe:1'])
  return (x: number, y: number): Buffer => data.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3)
}

describe.each(SIGNALS)('a video with %s', (signal) => {
  let original: Buffer
  let file: string
  beforeAll(async () => {
    original = await hdrVideo(signal, chart(signal))
    file = await saved(original)
  })

  it.each(['av1', 'h264'] as const)('gets normal colors in %s', async (format) => {
    const analysis = await analyze(ffmpeg, file)
    expect(analysis.hdr).toBe(true)
    expect(reasonToKeep(analysis)).toBeUndefined()
    const job = planJob(analysis, lookOf(analysis, false), format, SETTINGS, false)
    const content = await encode(ffmpeg, file, job, format === 'av1' ? 10 : 8)
    expect(await about(content)).toMatchObject({ codec: format, frames: 30, colors: 'tv bt709 bt709 bt709' })
    // The original says how bright it is, and the new file must not.
    const known = /Mastering display|Content light level/
    expect((await notes(original)).join()).toMatch(known)
    expect((await notes(content)).join()).not.toMatch(known)
    const colorAt = await pixels(await saved(content))
    let before = 0
    for (let x = 4; x < 320; x += 8) {
      const [red, green, blue] = colorAt(x, 40)
      expect(Math.max(red!, green!, blue!) - Math.min(red!, green!, blue!)).toBeLessThanOrEqual(2)
      expect(green!).toBeGreaterThanOrEqual(before)
      before = green!
    }
    expect(before).toBeGreaterThan(252)
    expect(furthest(colorAt(50, 140), [230, 230, 230])).toBeLessThan(4)
    expect(furthest(colorAt(160, 140), SKIN)).toBeLessThan(5)
    expect(furthest(colorAt(270, 140), RED)).toBeLessThan(6)
  })

  it('is compared with the same colors, and gets them in its poster', async ({ skip }) => {
    const analysis = await analyze(ffmpeg, file)
    const look = lookOf(analysis, false)
    const poster = await sharp(await createPoster(ffmpeg, file, look, 'webp'))
      .raw()
      .toBuffer()
    const at = (x: number, y: number): Buffer => poster.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3)
    expect(furthest(at(50, 140), [230, 230, 230])).toBeLessThan(4)
    expect(furthest(at(160, 140), SKIN)).toBeLessThan(5)
    skip(!ffmpeg.filters.has('libvmaf'), 'The ffmpeg of Ubuntu has no VMAF')
    const job = planJob(analysis, look, 'av1', SETTINGS, false)
    const { score } = await chooseQuality(ffmpeg, file, job, analysis.seconds, 94)
    expect(score).toBeGreaterThan(94)
  })
})

it('works in folders with special characters', async () => {
  const file = await saved(await hdrVideo('hlg', chart('hlg'), { width: 64, height: 36 }))
  const folder = path.join(TMP, "it's [1], 2; 100%")
  await mkdir(folder, { recursive: true })
  const names = ['TMPDIR', 'TEMP', 'TMP']
  const before = names.map((name) => process.env[name])
  for (const name of names) process.env[name] = folder
  try {
    const analysis = await analyze(ffmpeg, file)
    const job = planJob(analysis, lookOf(analysis, false), 'h264', SETTINGS, false)
    expect((await about(await encode(ffmpeg, file, job, 20))).frames).toBe(30)
    expect(await readdir(folder)).toEqual([])
  } finally {
    for (const [i, name] of names.entries()) {
      if (before[i] === undefined) delete process.env[name]
      else process.env[name] = before[i]
    }
  }
})

describe('HDR videos that stay', () => {
  it('are those with colors that ffmpeg cannot read', async () => {
    const plain = await hdrVideo('hlg', chart('hlg'))
    const bare = await video({ extra: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le'] })
    const look = async (content: Buffer) => analyze(ffmpeg, await saved(content))
    // iPhones write profile 8 with a normal HLG picture. In profile 5, only Dolby Vision has the colors.
    expect(reasonToKeep(await look(withDolby(plain, 8, 4)))).toBeUndefined()
    expect(reasonToKeep(await look(withDolby(bare, 5, 0)))).toMatch('Dolby Vision')
    expect(reasonToKeep(await look(withDolby(bare, 10, 0)))).toMatch('Dolby Vision')
    expect(reasonToKeep(await look(bare))).toBeUndefined()
    const other = await hdrVideo('pq', chart('pq'), { matrix: 'ictcp' })
    expect(reasonToKeep(await look(other))).toMatch('unusual')
  })

  it('are all, when ffmpeg cannot apply a table', async () => {
    const analysis = await analyze(ffmpeg, await saved(await hdrVideo('hlg', chart('hlg'))))
    const look = lookOf(analysis, false)
    expect(cannotPaint(look, ffmpeg)).toBeUndefined()
    const simple = { ...ffmpeg, filters: new Set(['scale', 'sidedata']) }
    expect(cannotPaint(look, simple)).toMatch('no filter "lut3d"')
    const { hdr, ...normal } = look
    expect(hdr).toEqual({ signal: 'hlg', range: 'tv', version: 1 })
    expect(cannotPaint(normal, simple)).toBeUndefined()
  })
})

it('changes nothing for other videos', async () => {
  const analysis = await analyze(ffmpeg, await saved(await video()))
  // The names of files in the cache come from this. Anything new would encode all videos again.
  expect(analysis).not.toHaveProperty('dolbyOnly')
  expect(Object.keys(lookOf(analysis, false))).toEqual(['width', 'height', 'every', 'colors'])
})
