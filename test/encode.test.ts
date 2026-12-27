import { findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import sharp from 'sharp'
import { beforeAll, expect, it } from 'vite-plus/test'
import { analyze } from '../src/analyze.ts'
import { encode } from '../src/encode.ts'
import type { VideoFormat } from '../src/options.ts'
import { lookOf, planJob } from '../src/plan.ts'
import { createPoster } from '../src/poster.ts'
import { chooseQuality } from '../src/search.ts'
import { TMP, ffmpeg as run } from './helpers.ts'
import { TONE, about, saved, video } from './videos.ts'

let ffmpeg: Ffmpeg
beforeAll(async () => {
  ffmpeg = (await findFfmpeg({ root: TMP }))!
})

async function make(file: string, format: VideoFormat, crf: number, unheard = false): Promise<Buffer> {
  const analysis = await analyze(ffmpeg, file)
  const job = planJob(analysis, lookOf(analysis, false), format, { effort: 'fast', sound: 'auto' }, unheard)
  return encode(ffmpeg, file, job, crf)
}

/** The largest and the average difference between two pictures. */
async function difference(a: Uint8Array, b: Uint8Array): Promise<number> {
  const [one, two] = await Promise.all([a, b].map((image) => sharp(image).removeAlpha().raw().toBuffer()))
  return one!.reduce((sum, value, i) => sum + Math.abs(value - two![i]!), 0) / one!.length
}
/** ffmpeg blurs colors in another way when it turns ten bits into a PNG, so there are eight first. */
const picture = (file: string, at: number): Buffer => {
  const one = ['-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'format=yuv420p,format=rgb24']
  return run([...one, '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'])
}

it.each(['av1', 'h264'] as const)('keeps the pictures, their order and the sound in %s', async (format) => {
  const original = await saved(await video({ sound: TONE, seconds: 2 }))
  const content = await make(original, format, format === 'av1' ? 24 : 18)
  const facts = await about(content)
  expect(facts).toMatchObject({ codec: format, width: 320, height: 180, frames: 60, audio: 'aac' })
  expect(facts.pixels).toBe(format === 'av1' ? 'yuv420p10le' : 'yuv420p')
  // Browsers guess the colors of H.264 files, but not of AV1 files.
  const sd = 'tv smpte170m smpte170m smpte170m'
  expect(facts.colors).toBe(format === 'av1' ? sd : 'undefined undefined undefined undefined')
  // The number in this picture is another one 0.1 seconds later.
  const file = await saved(content)
  for (const at of [0, 0.5, 1.5]) {
    const [same, later] = [picture(original, at), picture(original, at + 0.2)]
    expect(await difference(picture(file, at), same)).toBeLessThan(2)
    expect(await difference(picture(file, at), later)).toBeGreaterThan(4)
  }
  expect(await make(original, format, format === 'av1' ? 24 : 18)).toEqual(content)
  expect(content.toString('latin1')).not.toMatch(/Lavf/)
  if (format === 'av1') expect(content.includes('sdtp')).toBe(false)
})

it('gives posters the colors that browsers show', async () => {
  const gray = 'color=gray'
  const paint = ['-vf', 'format=yuv420p,geq=lum=140:cb=100:cr=170', '-c:v', 'libx264', '-crf', '1']
  // The same numbers are other colors in a large video when the file does not say more.
  for (const [width, height, expected] of [
    [1280, 720, [220, 128, 85]],
    [320, 180, [211, 121, 88]],
  ] as const) {
    const file = await saved(await video({ picture: gray, width, height, seconds: 0.2, extra: paint }))
    const poster = await createPoster(ffmpeg, file, lookOf(await analyze(ffmpeg, file), false), 'webp')
    const pixel = await sharp(poster).extract({ left: 64, top: 64, width: 1, height: 1 }).raw().toBuffer()
    for (const [i, value] of expected.entries()) expect(Math.abs(pixel[i]! - value)).toBeLessThan(4)
  }
})

it('removes the sound, turns pictures, and takes fewer of them', async () => {
  const original = await saved(await video({ sound: TONE }))
  expect((await about(await make(original, 'h264', 25, true))).audio).toBeUndefined()
  const turned = original.replace('.mp4', '-turned.mp4')
  run(['-display_rotation', '90', '-i', original, '-c', 'copy', turned])
  const upright = await saved(await make(turned, 'h264', 18))
  expect(await about(await make(turned, 'h264', 18))).toMatchObject({ width: 180, height: 320 })
  expect(await difference(picture(upright, 0.5), picture(turned, 0.5))).toBeLessThan(3)
  const fast = await saved(await video({ rate: 240, seconds: 0.5 }))
  expect((await about(await make(fast, 'h264', 25))).frames).toBe(30)
})

it('measures the same pictures at every frame rate', async ({ skip }) => {
  skip(!ffmpeg.filters.has('libvmaf'), 'The ffmpeg of Ubuntu has no VMAF')
  for (const rate of ['30', '30000/1001', '24000/1001', '50']) {
    const file = await saved(
      await video({ extra: ['-r', rate, '-c:v', 'libx264', '-crf', '4', '-preset', 'ultrafast'] }),
    )
    const analysis = await analyze(ffmpeg, file)
    const settings = { effort: 'fast', sound: 'auto' } as const
    const job = planJob(analysis, lookOf(analysis, false), 'h264', settings, false)
    // One wrong picture is enough for a much lower score.
    const { score } = await chooseQuality(ffmpeg, file, job, analysis.seconds, 94)
    expect(score).toBeGreaterThan(94)
  }
})

it('works without VMAF', async () => {
  const file = await saved(await video())
  const analysis = await analyze(ffmpeg, file)
  const settings = { effort: 'fast', sound: 'auto' } as const
  const job = planJob(analysis, lookOf(analysis, false), 'av1', settings, false)
  const simple = { ...ffmpeg, filters: new Set(['scale']) }
  expect(await chooseQuality(simple, file, job, 1, 94)).toEqual({ crf: 30, score: undefined })
  expect(await chooseQuality(simple, file, job, 1, 90)).toEqual({ crf: 36, score: undefined })
})

it('creates a poster that looks like the first picture', async () => {
  const file = await saved(await video({ width: 640, height: 360 }))
  const look = lookOf(await analyze(ffmpeg, file), false)
  for (const format of ['webp', 'avif'] as const) {
    const poster = await createPoster(ffmpeg, file, look, format)
    const meta = await sharp(poster).metadata()
    expect([meta.width, meta.height]).toEqual([640, 360])
    expect(await difference(poster, picture(file, 0))).toBeLessThan(4)
  }
})
