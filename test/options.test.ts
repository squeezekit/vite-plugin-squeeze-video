import { describe, expect, it } from 'vite-plus/test'
import squeezeVideo, { type VideoOptions } from '../src/index.ts'
import { resolveOptions } from '../src/options.ts'

const resolve = (options: unknown, env = {}) => resolveOptions(options as VideoOptions, env)

describe('resolveOptions', () => {
  it.each([
    [{ qualty: 90 }, 'Unknown option "qualty". Did you mean "quality"?'],
    [{ formats: 'av1' }, '"formats" must be "auto" or a list of formats, got "av1".'],
    [{ formats: [] }, '"formats" must be "auto" or a list of formats'],
    [{ formats: ['vp9'] }, '"formats" must be one of "av1", "h264", got "vp9".'],
    [{ quality: 0 }, '"quality" must be a number from 1 to 100, got 0.'],
    [{ maxSize: 1.5 }, '"maxSize" must be false or a whole number of at least 16, got 1.5.'],
    [{ sound: 'no' }, '"sound" must be one of "auto", true, false, got "no".'],
    [{ streaming: 60 }, '"streaming" must be an object, got 60.'],
    [
      { streaming: { minSecond: 60 } },
      'Unknown option in "streaming" "minSecond". Did you mean "minSeconds"?',
    ],
    [
      { streaming: { minSeconds: -1 } },
      '"minSeconds" of "streaming" must be a number of at least 0, got -1.',
    ],
    [
      { videos: { 'a/*': { streaming: { minSeconds: '9' } } } },
      '"minSeconds" of "streaming" of "a/*" must be a number of at least 0, got "9".',
    ],
    [{ small: 640 }, '"small" must be an object, got 640.'],
    [{ small: { widht: 640 } }, 'Unknown option in "small" "widht". Did you mean "width"?'],
    [{ small: { screen: 0 } }, '"screen" of "small" must be a positive whole number'],
    [{ videos: { 'a/*': { qualiti: 90 } } }, 'Unknown option for the videos "a/*" "qualiti"'],
    [{ videos: { 'a/*': { quality: 'x' } } }, '"quality" of "a/*" must be a number from 1 to 100, got "x".'],
    [{ effort: 'max' }, '"effort" must be one of "fast", "balanced", "best", got "max".'],
    [{ poster: 'a.png' }, '"poster" must be true or false, got "a.png".'],
    [{ public: true }, '"public" must be one of "clean", "encode", false, got true.'],
    [{ concurrency: 0 }, '"concurrency" must be a positive whole number'],
    [{ ffmpeg: true }, '"ffmpeg" must be a path, got true.'],
  ])('%j', (options, message) => {
    expect(() => resolve(options)).toThrow(message)
  })

  it('lets some videos have other settings', () => {
    const { videos } = resolve({
      maxSize: 1920,
      videos: { 'hero/*': { quality: 90, sound: false }, 'demo/*': { maxSize: false } },
    })
    expect(videos).toEqual([
      { pattern: 'hero/*', settings: { quality: 90, maxSize: 1920, sound: false, streaming: false } },
      { pattern: 'demo/*', settings: { quality: 94, maxSize: false, sound: 'auto', streaming: false } },
    ])
  })

  it('lets browsers change the quality of some videos', () => {
    expect(resolve({}).streaming).toBe(false)
    expect(resolve({ streaming: true }).streaming).toEqual({ minSeconds: 30 })
    const { streaming, videos } = resolve({
      streaming: { minSeconds: 60 },
      videos: { 'a/*': { quality: 90 }, 'b/*': { streaming: false }, 'c/*': { streaming: {} } },
    })
    expect(streaming).toEqual({ minSeconds: 60 })
    expect(videos.map(({ settings }) => settings.streaming)).toEqual([
      { minSeconds: 60 },
      false,
      { minSeconds: 30 },
    ])
  })

  it('fills in the version for small screens', () => {
    expect(resolve({}).small).toEqual({ width: 1280, screen: 640 })
    expect(resolve({ small: true }).small).toEqual({ width: 1280, screen: 640 })
    expect(resolve({ small: { width: 960 } }).small).toEqual({ width: 960, screen: 640 })
    expect(resolve({ small: false }).small).toBe(false)
  })

  it('reads the environment', () => {
    const env = { SQUEEZEKIT_VIDEO_CACHE_DIR: '/tmp/a', SQUEEZEKIT_VIDEO_CONCURRENCY: '3' }
    expect(resolve({ cacheDir: 'b', concurrency: 1 }, env)).toMatchObject({
      cacheDir: '/tmp/a',
      concurrency: 3,
    })
    expect(resolve({}, { SQUEEZEKIT_VIDEO_DISABLE: '1' }).disabled).toBe(true)
    process.env['SQUEEZEKIT_VIDEO_DISABLE'] = 'true'
    expect(squeezeVideo()).toEqual([])
    delete process.env['SQUEEZEKIT_VIDEO_DISABLE']
  })
})
