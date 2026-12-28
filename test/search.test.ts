import { describe, expect, it } from 'vite-plus/test'
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { chooseQuality, rangeFor, samples, searchQuality } from '../src/search.ts'
import type { EncodeJob } from '../src/plan.ts'

const RANGE = { best: 24, careful: 36, start: 30, step: 0.25 }

describe('searchQuality', () => {
  const run = async (score: (crf: number) => number, goal = 94) => {
    const tried: number[] = []
    const choice = await searchQuality(RANGE, goal, async (crf) => {
      tried.push(crf)
      return score(crf)
    })
    return { ...choice, tried }
  }

  it('finds the strongest compression that is good enough', async () => {
    const { crf, score, tried } = await run((value) => 100 - (value - 16) / 2)
    expect(crf).toBe(28)
    expect(score).toBe(94)
    expect(tried.length).toBeLessThanOrEqual(4)
    for (const steep of [0.2, 0.7, 1.3, 2]) {
      const found = await run((value) => 96 - (value - 24) * steep)
      expect(found.score).toBeGreaterThanOrEqual(94)
      expect(96 - (found.crf + 2 - 24) * steep < 94 || found.crf === 36).toBe(true)
    }
  })

  it('stops at the ends of the range', async () => {
    expect(await run(() => 99)).toMatchObject({ crf: 36, tried: [30, 36] })
    expect(await run(() => 50)).toMatchObject({ crf: 24, score: 50, tried: [30, 24] })
  })

  it('needs two trials for most videos', async () => {
    // Scores of real videos with 24, 30 and 36: water, a face, and a person with a guitar.
    for (const [a, b, c] of [
      [94.9, 93.7, 91.9],
      [98.1, 97.3, 96.4],
      [96.7, 96.3, 95.7],
    ] as const) {
      const { score, tried } = await run((crf) =>
        crf < 30 ? a + ((b - a) * (crf - 24)) / 6 : b + ((c - b) * (crf - 30)) / 6,
      )
      expect(score).toBeGreaterThanOrEqual(94)
      expect(tried).toHaveLength(2)
    }
  })
})

it('spreads the measured parts over long videos', () => {
  expect(samples(5)).toEqual([{ start: 0, length: 7 }])
  expect(samples(100).map(({ start }) => start)).toEqual([11.75, 36.75, 61.75, 86.75])
  const short = samples(6.5)
  for (const [i, { start, length }] of short.entries()) {
    expect(start + length).toBeLessThanOrEqual(short[i + 1]?.start ?? 6.5)
  }
})

it('does not measure very small videos', async () => {
  const measured: string[][] = []
  const ffmpeg = {
    filters: new Set(['libvmaf']),
    run: async (args: string[]) => (measured.push(args), 'VMAF score: 95'),
  } as unknown as Ffmpeg
  const choose = (width: number, height: number) => {
    const look = { width, height, every: 1, colors: undefined }
    const job: EncodeJob = { format: 'h264', look, effort: 'fast', keyEvery: 30, sound: false }
    return chooseQuality(ffmpeg, 'a.mp4', job, 1, 94)
  }
  expect(await choose(64, 32)).toEqual({ crf: 22, score: undefined })
  expect(await choose(32, 64)).toEqual({ crf: 22, score: undefined })
  expect(measured).toEqual([])
  expect(await choose(34, 34)).toMatchObject({ score: 95 })
})

it('allows stronger compression for a lower goal', () => {
  const job = (format: 'av1' | 'h264') => ({ format }) as EncodeJob
  expect(rangeFor(job('av1'), 94)).toEqual({ best: 24, careful: 36 })
  expect(rangeFor(job('h264'), 94)).toEqual({ best: 18, careful: 25 })
  expect(rangeFor(job('av1'), 80).careful).toBeGreaterThan(50)
  const high = rangeFor(job('av1'), 99)
  expect(high.best).toBeLessThan(20)
  expect(high.careful).toBeLessThan(36)
  for (const goal of [1, 50, 100]) {
    for (const format of ['av1', 'h264'] as const) {
      const { best, careful } = rangeFor(job(format), goal)
      expect(best).toBeGreaterThan(0)
      expect(careful).toBeGreaterThanOrEqual(best)
      expect(careful).toBeLessThanOrEqual(format === 'av1' ? 60 : 40)
    }
  }
})
