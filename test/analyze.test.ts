import { findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { analyze, type Analysis } from '../src/analyze.ts'
import type { VideoFormat } from '../src/options.ts'
import { lookOf, planJob, playsEverywhere, reasonToKeep } from '../src/plan.ts'
import { TMP, ffmpeg as run } from './helpers.ts'
import { SILENCE, TONE, saved, video, type VideoRequest } from './videos.ts'

let ffmpeg: Ffmpeg
beforeAll(async () => {
  ffmpeg = (await findFfmpeg({ root: TMP }))!
})
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast']

const look = async (request: VideoRequest): Promise<Analysis & { file: string }> => {
  const file = await saved(await video(request), request.extension)
  return { ...(await analyze(ffmpeg, file)), file }
}
const plan = (analysis: Analysis, unheard = false, sound: 'auto' | boolean = 'auto') =>
  planJob(analysis, lookOf(analysis, false), 'av1', { effort: 'fast', sound }, unheard)

describe('analyze', () => {
  it('reads a normal video', async () => {
    const about = await look({ sound: TONE, seconds: 2 })
    expect(about).toMatchObject({ codec: 'h264', width: 320, height: 180, rate: 30, seconds: 2 })
    expect(about).toMatchObject({ transparent: false, interlaced: false, hdr: false, keyEvery: 60 })
    expect(about.sound).toMatchObject({ codec: 'aac', channels: 1, silent: false })
    expect(playsEverywhere(about, about.file)).toBe(true)
    expect(playsEverywhere(about, 'a.mov')).toBe(false)
    expect(reasonToKeep(about)).toBeUndefined()
  })

  it('notices what a video needs', async () => {
    const [quiet, dense, vp9, fast, wide] = await Promise.all([
      look({ sound: SILENCE }),
      look({ extra: [...X264, '-g', '3'] }),
      look({ extension: 'webm', extra: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime'] }),
      look({ rate: 240, seconds: 0.5 }),
      look({ extra: ['-vf', 'setsar=4/3', ...X264] }),
    ])
    expect(quiet.sound).toMatchObject({ channels: 2, silent: true })
    expect(plan(quiet).sound).toBe(false)
    expect(plan(quiet, false, true).sound).not.toBe(false)
    // Somebody moves through this one by scrolling.
    expect(dense.keyEvery).toBe(3)
    expect(plan(dense).keyEvery).toBe(3)
    expect(vp9).toMatchObject({ codec: 'vp9', keyEvery: 30, sound: undefined })
    expect(playsEverywhere(vp9, vp9.file)).toBe(false)
    expect(plan(fast).look.every).toBe(4)
    expect(plan(fast).keyEvery).toBe(300)
    expect(wide).toMatchObject({ width: 427, height: 180 })
    expect(plan(wide).look.width).toBe(428)
  })

  it('turns videos like the file says', async () => {
    const file = await saved(await video())
    const turned = file.replace('.mp4', '-turned.mp4')
    run(['-display_rotation', '90', '-i', file, '-c', 'copy', turned])
    expect(await analyze(ffmpeg, turned)).toMatchObject({ width: 180, height: 320 })
  })

  it('knows videos that have to stay', async () => {
    const colors = 'colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc'
    const [glass, hdr, old] = await Promise.all([
      look({
        picture: 'color=red@0.5',
        extension: 'webm',
        extra: ['-vf', 'format=yuva420p', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p'],
      }),
      look({ extra: ['-c:v', 'libx264', '-x264-params', colors] }),
      look({ extra: ['-vf', 'setfield=tff', '-flags', '+ildct+ilme', '-c:v', 'libx264'] }),
    ])
    expect(reasonToKeep(glass)).toMatch('transparent')
    expect(reasonToKeep(hdr)).toMatch('HDR')
    expect(reasonToKeep(old)).toMatch('interlaced')
  })

  it('says when a file is not a video', async () => {
    await expect(analyze(ffmpeg, await saved(Buffer.from('nothing')))).rejects.toThrow()
  })
})

describe('planJob', () => {
  it('decides what happens to the sound', async () => {
    const about = await look({ sound: TONE })
    expect(plan(about).sound).toBe('copy')
    expect(plan(about, true).sound).toBe(false)
    expect(plan(about, true, true).sound).toBe('copy')
    expect(plan(about, false, false).sound).toBe(false)
    const surround = { ...about, sound: { ...about.sound!, codec: 'ac3', channels: 6 } }
    expect(plan(surround).sound).toEqual({ channels: 2, bitrate: 160 })
  })

  it('writes down the colors that browsers would guess', async () => {
    const about = await look({})
    expect(lookOf(about, false).colors?.matrix).toBe('smpte170m')
    const large = { ...about, width: 2560, height: 1080 }
    // The small version has fewer than 720 rows, but the colors of the large one.
    expect(lookOf(large, false, 1280)).toMatchObject({
      width: 1280,
      height: 540,
      colors: { matrix: 'bt709' },
    })
    expect(lookOf({ ...about, colors: ['tv', 'bt709'] }, false).colors).toBeUndefined()
    // The guess for an H.264 file of the same size is the same as for the original.
    const colorsOf = (format: VideoFormat, maxSize: number | false): string | undefined =>
      planJob(large, lookOf(large, maxSize), format, { effort: 'fast', sound: 'auto' }, false).look.colors
        ?.matrix
    expect([colorsOf('h264', false), colorsOf('h264', 1280)]).toEqual([undefined, 'bt709'])
    expect([colorsOf('av1', false), colorsOf('av1', 1280)]).toEqual(['bt709', 'bt709'])
  })

  it('only makes videos smaller', async () => {
    const about = await look({})
    expect(lookOf(about, 1000)).toMatchObject({ width: 320, height: 180 })
    expect(lookOf(about, 100)).toMatchObject({ width: 100, height: 56 })
    expect(lookOf({ ...about, width: 641, height: 361 }, false)).toMatchObject({ width: 642, height: 362 })
  })
})
