import { execFileSync } from 'node:child_process'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'
import sharp from 'sharp'
import { createLogger, createServer, type InlineConfig } from 'vite'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { analyze } from '../src/analyze.ts'
import { encode } from '../src/encode.ts'
import { picturesOf, readGif, withBrowserTimes } from '../src/gif.ts'
import squeezeVideo, { type VideoOptions } from '../src/index.ts'
import type { VideoFormat } from '../src/options.ts'
import { lookOf, planJob, reasonToKeep } from '../src/plan.ts'
import { samples } from '../src/search.ts'
import { tryVideo } from '../src/tools.ts'
import { BLACK, BLUE, GREEN, NOTHING, RED, WHITE, gif, moving, painted, type GifPicture } from './gifs.ts'
import { TMP, ffmpeg as run, fixture, page, project, type Output } from './helpers.ts'
import { about, saved, video } from './videos.ts'

const FAST: VideoOptions = { effort: 'fast' }
const MODERN = { build: { target: ['chrome125', 'firefox125', 'edge125'] } }

let ffmpeg: Ffmpeg
let demo: Buffer
let glass: Buffer
beforeAll(async () => {
  ffmpeg = (await findFfmpeg({ root: TMP }))!
  demo = moving([10, 10, 10, 10, 10, 50])
  glass = gif({ pictures: [0, 20].map((from) => ({ ...HOLES, pixel: (x) => (x < from ? RED : NOTHING) })) })
})

const HOLES = { transparent: NOTHING, disposal: 2 }
const PART = { left: 10, top: 10, width: 20, height: 20 }

/** When each picture of a video starts and how long it stays, in hundredths of a second. */
async function timesOf(content: Uint8Array): Promise<[start: number, length: number][]> {
  const show = ['-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0']
  const text = execFileSync('ffprobe', ['-v', 'error', ...show, await saved(content)]).toString()
  const rows = text.trim().split('\n')
  const times = rows.map((row) => row.split(',').map((value) => Math.round(Number(value) * 100)))
  return (times as [number, number][]).toSorted(([a], [b]) => a - b)
}

/** The color in the middle of a part of a picture. */
async function colorAt(content: Uint8Array, at: number, x: number, y: number): Promise<number[]> {
  const one = ['-ss', String(at), '-i', await saved(content), '-frames:v', '1', '-vf', 'format=rgb24']
  const { data, info } = await sharp(run([...one, '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']))
    .raw()
    .toBuffer({ resolveWithObject: true })
  return [...data.subarray((y * info.width + x) * info.channels).subarray(0, 3)]
}

describe('readGif', () => {
  it('uses the times of browsers', () => {
    const file = moving([0, 1, 2, 3, 7, 200])
    expect(readGif(file)).toEqual({
      width: 96,
      height: 64,
      times: [10, 10, 2, 3, 7, 200],
      open: false,
      painted: false,
    })
    const copy = withBrowserTimes(file)
    expect(copy).toHaveLength(file.length)
    expect(readGif(copy)).toEqual(readGif(file))
    expect(copy.filter((byte, i) => byte !== file[i])).toHaveLength(2)
    expect(file).toEqual(moving([0, 1, 2, 3, 7, 200]))
  })

  it('knows whether all pictures stay for the same time', () => {
    const of = (...delays: number[]) => picturesOf(readGif(moving(delays)))
    expect(of(6, 7, 7)).toEqual({ count: 3, usual: 0.067, last: 0.07, even: true })
    expect(of(5, 5, 200)).toEqual({ count: 3, usual: 0.7, last: 2, even: false })
  })

  /** Edge shows the page through the first ones, and ffmpeg paints a color there. */
  it.each<[string, boolean, GifPicture[], boolean?]>([
    // The last value says whether ffmpeg paints a color there. It only stands where it does not.
    [
      'a first picture with holes that leaves space',
      true,
      [{ ...PART, pixel: (x) => (x > 9 ? BLUE : NOTHING), transparent: NOTHING }, { pixel: GREEN }],
      false,
    ],
    ['a first picture that leaves space', true, [{ ...PART, pixel: RED }, { pixel: GREEN }]],
    ['a first picture at another place', true, [{ left: 10, pixel: RED }, { pixel: GREEN }]],
    [
      'a smaller picture after one that was cleared',
      true,
      [
        { pixel: RED, disposal: 2 },
        { ...PART, pixel: GREEN },
      ],
    ],
    [
      'a picture with holes after one that was cleared',
      true,
      [
        { pixel: RED, disposal: 2 },
        { pixel: (x) => (x > 9 ? BLUE : NOTHING), transparent: NOTHING },
      ],
    ],
    [
      'a smaller picture when nothing was there before',
      true,
      [
        { pixel: RED, disposal: 3 },
        { ...PART, pixel: GREEN },
      ],
    ],
    [
      'cleared pictures that the next one covers',
      false,
      [
        { pixel: RED, disposal: 2 },
        { pixel: GREEN, disposal: 2 },
      ],
    ],
    [
      'a smaller picture that is removed again',
      false,
      [{ pixel: RED }, { ...PART, pixel: GREEN, disposal: 3 }, { ...PART, left: 30, pixel: BLUE }],
    ],
    [
      'holes that show the picture before',
      false,
      [{ pixel: RED }, { pixel: (x) => (x > 9 ? BLUE : NOTHING), transparent: NOTHING }],
    ],
  ])('finds out whether the page is visible: %s', (_, open, pictures, painted = open) => {
    expect(readGif(gif({ pictures }))).toMatchObject({ open, painted })
  })

  it('refuses files that browsers and ffmpeg show in another way', () => {
    const whole = moving([10, 10])
    expect(() => readGif(Buffer.from('not a picture at all'))).toThrow('it is not a GIF file')
    expect(() => readGif(whole.subarray(0, -900))).toThrow('its end is missing')
    expect(() => readGif(gif({ pictures: [] }))).toThrow('it has no picture')
    expect(() => readGif(gif({ pictures: [{ pixel: RED, width: 100 }] }))).toThrow(
      'its first picture is too large',
    )
    // Many programs forget the last byte.
    expect(readGif(whole.subarray(0, -1))).toEqual(readGif(whole))
  })
})

describe('the analysis', () => {
  const look = async (content: Uint8Array) => analyze(ffmpeg, await saved(content, 'gif'))

  it('describes a GIF like a video', async () => {
    const analysis = await look(demo)
    expect(analysis).toMatchObject({ codec: 'gif', width: 96, height: 64, transparent: false, seconds: 1 })
    expect(analysis.gif).toEqual({ count: 6, usual: 0.167, last: 0.5, even: false })
    expect(reasonToKeep(analysis)).toBeUndefined()
  })

  it('leaves transparent GIFs and those with one picture alone', async () => {
    expect(reasonToKeep(await look(glass))).toMatch(/^it is transparent/)
    const open = gif({ pictures: [{ ...PART, pixel: RED }, { pixel: GREEN }] })
    expect(reasonToKeep(await look(open))).toMatch(/^it is transparent/)
    expect(reasonToKeep(await look(gif({ pictures: [{ pixel: RED }] })))).toBe('it has only one picture')
    // Here transparent pixels only make the file smaller.
    const pixel = (x: number) => (x > 9 ? BLUE : NOTHING)
    const optimized = gif({ pictures: [{ pixel: RED }, { pixel, transparent: NOTHING }] })
    expect(reasonToKeep(await look(optimized))).toBeUndefined()
  })

  it('measures parts of long GIFs by their pictures', () => {
    expect(samples(100, { count: 90, usual: 1, last: 1, even: true })).toEqual([{ start: 0, length: 90 }])
    const parts = samples(100, { count: 1000, usual: 0.1, last: 0.1, even: true })
    expect(parts).toHaveLength(4)
    for (const { start, length } of parts) {
      expect(Number.isInteger(start)).toBe(true)
      expect(start + length).toBeLessThanOrEqual(1000)
    }
  })
})

describe.each(['av1', 'h264'] as const)('a GIF in %s', (format: VideoFormat) => {
  const make = async (content: Uint8Array): Promise<Buffer> => {
    const file = await saved(content, 'gif')
    const analysis = await analyze(ffmpeg, file)
    const job = planJob(analysis, lookOf(analysis, false), format, { effort: 'fast', sound: 'auto' }, false)
    return encode(ffmpeg, file, job, format === 'av1' ? 24 : 18)
  }

  it('shows each picture as long as browsers do', async () => {
    // ffmpeg would show the first two for 0.1 and 0.01 seconds, and could lose the time of the last one.
    const content = await make(moving([0, 1, 2, 3, 7, 10, 200]))
    expect(await timesOf(content)).toEqual([
      [0, 10],
      [10, 10],
      [20, 2],
      [22, 3],
      [25, 7],
      [32, 10],
      [42, 200],
    ])
    const [blue, white] = [await colorAt(content, 0.22, 28, 24), await colorAt(content, 0.22, 4, 24)]
    expect(blue[2]! - blue[0]!).toBeGreaterThan(200)
    expect(Math.min(...white)).toBeGreaterThan(245)
  })

  it('keeps the colors, and says which ones they are', async () => {
    const corner = (x: number, y: number): number =>
      [RED, GREEN, BLUE, 7][(y > 31 ? 2 : 0) + (x > 47 ? 1 : 0)]!
    const content = await make(gif({ pictures: [{ pixel: corner }, { pixel: corner }] }))
    expect((await about(content)).colors).toBe('tv bt709 bt709 iec61966-2-1')
    for (const [x, y, color] of [
      [12, 12, [255, 0, 0]],
      [72, 12, [0, 160, 0]],
      [12, 48, [0, 0, 255]],
      [72, 48, [128, 128, 128]],
    ] as const) {
      const found = await colorAt(content, 0, x, y)
      for (const [i, value] of color.entries()) expect(Math.abs(found[i]! - value)).toBeLessThan(6)
    }
  })

  it('gets one more pixel when a side is odd, and no blur', async () => {
    const pixel = (x: number): number => (x % 2 ? BLACK : WHITE)
    const content = await make(gif({ width: 129, height: 95, pictures: [{ pixel }, { pixel }] }))
    expect(await about(content)).toMatchObject({ width: 130, height: 96, frames: 2 })
    const columns = await Promise.all([20, 21, 40, 41].map((x) => colorAt(content, 0, x, 20)))
    expect(columns.map(([red]) => Math.round(red! / 255))).toEqual([1, 0, 1, 0])
  })
})

it('can be tried without a build', async () => {
  const file = await saved(moving(Array.from({ length: 120 }, () => 5)), 'gif')
  const { bytes, seconds, format, reason } = await tryVideo(ffmpeg, file, true)
  expect(reason).toBeUndefined()
  expect(seconds).toBe(6)
  expect(format).toBe('AV1')
  // Only the measured parts are encoded, so this is about right.
  const analysis = await analyze(ffmpeg, file)
  const job = planJob(analysis, lookOf(analysis, false), 'av1', { effort: 'fast', sound: 'auto' }, true)
  const real = (await encode(ffmpeg, file, job, 30)).length
  expect(bytes / real).toBeGreaterThan(0.5)
  expect(bytes / real).toBeLessThan(2)
})

it.each([2, 120])('can be tried with %i tiny pictures', async (count) => {
  // ffmpeg stops here with AV1, because a picture needs more space than its pixels.
  const pictures = Array.from({ length: count }, (_, i) => ({ pixel: i % 2 ? RED : GREEN }))
  const file = await saved(gif({ width: 2, height: 2, pictures }), 'gif')
  const { format, reason } = await tryVideo(ffmpeg, file, true)
  expect({ format, reason }).toEqual({ format: 'H.264', reason: undefined })
})

it('cannot be tried when ffmpeg shows it in another way than browsers', async () => {
  expect(await tryVideo(ffmpeg, await saved(painted, 'gif'), true)).toMatchObject({
    bytes: painted.length,
    reason: expect.stringContaining('it is transparent'),
  })
})

/** The elements of a page, without the parts of names that Vite adds. */
const tidy = (text: string): string =>
  text
    .slice(text.indexOf('<body>') + 6, text.indexOf('</body>'))
    .replace(/\/assets\/([\w.-]+?)-[\w-]{8}(\.\w+)/g, '$1$2')
    .replace(/data:image\/gif;base64,[^"]+/g, 'data:')
    .replace(/&quot;/g, "'")
    .replace(/av01[\w.]+/g, 'av01')
    .replace(/avc1[\w.]+/g, 'avc1')
const html = (body: string): string => page().replace('<body>', `<body>${body}`)
const media = ({ files }: Output): string[] =>
  files
    .filter((name) => /\.(?:mp4|gif|webp|avif)$/.test(name))
    .map((name) => name.replace(/^assets\/|-[\w-]{8}(?=\.)/g, ''))
    .toSorted()
const SOURCES = ['av01', 'avc1']
  .map((codec) => `<source src="demo.mp4" type="video/mp4; codecs='${codec}'" />`)
  .join('')
const FLAGS = 'autoplay loop muted playsinline'
const ALL = 'poster="demo.webp" width="96" height="64"'

describe('HTML', () => {
  const files = { 'main.js': '', 'demo.gif': '' as string | Uint8Array }
  beforeAll(() => {
    files['demo.gif'] = demo
  })
  const body = async (
    text: string,
    { options, config, more }: { options?: VideoOptions; config?: InlineConfig; more?: object } = {},
  ) => {
    const { build, messages } = await fixture(
      { ...files, 'index.html': html(text), ...more },
      { ...FAST, report: 'verbose', ...options },
    )
    const output = await build(config)
    return { output, text: tidy(await output.text('index.html')), messages: messages.join('\n') }
  }

  it('gets videos, a poster and the size', async () => {
    const { output, text, messages } = await body(`<video src="./demo.gif" ${FLAGS}></video>`)
    expect(text).toBe(`<video ${ALL} ${FLAGS}>${SOURCES}</video>`)
    // The GIF itself is not needed anymore.
    expect(media(output)).toEqual(['demo.mp4', 'demo.mp4', 'demo.webp'])
    for (const name of output.files.filter((file) => file.endsWith('.mp4'))) {
      expect((await timesOf(await output.read(name))).at(-1)).toEqual([50, 50])
    }
    expect(messages).toMatch(/1 video, .* files created/)
    expect(messages).not.toContain('cannot become a video')
  })

  it('works with a source, and with one file for modern browsers', async () => {
    const source = '<source src="./demo.gif" type="image/gif">'
    const { text } = await body(`<video ${FLAGS}>${source}</video>`)
    expect(text).toBe(`<video ${ALL} ${FLAGS}>${SOURCES}</video>`)
    const { text: modern } = await body(`<video src="./demo.gif" ${FLAGS}></video>`, { config: MODERN })
    expect(modern).toBe(`<video poster="demo.avif" width="96" height="64" src="demo.mp4" ${FLAGS}></video>`)
  })

  it('prefers a real video when there is one', async () => {
    const more = { 'demo.webm': await video({ extension: 'webm', extra: ['-c:v', 'libvpx-vp9'] }) }
    const sources = '<source src="./demo.gif"><source src="./demo.webm">'
    const { text } = await body(`<video>${sources}</video>`, { more })
    expect(text).toContain('width="320" height="180"')
  })

  it('makes a video of a GIF that is small already, and of one in public/', async () => {
    const tiny = gif({ width: 8, height: 8, pictures: [{ pixel: RED }, { pixel: GREEN }] })
    const { text, output } = await body('<video src="./tiny.gif"></video><video src="/open.gif"></video>', {
      more: { 'tiny.gif': tiny, 'public/open.gif': demo },
      options: { poster: false, dimensions: false },
    })
    // Safari cannot play tiny AV1 files, so there is only one file.
    expect(text).toMatch(/^<video src="tiny\.mp4"><\/video>/)
    expect(text.match(/<source src="open\.mp4"/g)).toHaveLength(2)
    expect(await output.read('open.gif')).toEqual(demo)
  })

  it('uses the settings of a GIF', async () => {
    const { output } = await body('<video src="./demo.gif"></video>', {
      options: { videos: { '*.gif': { maxSize: 48 } }, formats: ['h264'] },
    })
    expect(await about(await output.read(/mp4$/))).toMatchObject({ codec: 'h264', width: 48, height: 32 })
  })

  it('shows a GIF as the poster when it cannot become a video, and says why', async () => {
    const more = {
      'painted.gif': painted,
      'public/painted.gif': painted,
      'still.gif': gif({ pictures: [{ pixel: RED }] }),
    }
    const { text, messages, output } = await body(
      [
        '<video src="./painted.gif" loop></video>',
        '<video loop><source src="./still.gif"></video>',
        '<video src="/painted.gif"></video>',
        '<video poster="./demo.gif" src="./painted.gif"></video>',
      ].join('\n'),
      { more, options: { poster: false }, config: { build: { assetsInlineLimit: 0 } } },
    )
    expect(text.split('\n')).toEqual([
      '<video poster="painted.gif" src="painted.gif" loop></video>',
      '<video poster="still.gif" loop><source src="still.gif"></video>',
      '<video poster="/painted.gif" src="/painted.gif"></video>',
      '<video poster="demo.gif" src="painted.gif"></video>',
    ])
    expect(media(output)).toEqual(['demo.gif', 'painted.gif', 'painted.gif', 'still.gif'])
    expect(messages).toContain(
      'index.html:1 painted.gif cannot become a video: it is transparent in a way that ffmpeg does not see. No browser plays a GIF in <video>, so the element shows it as its poster. Use <img> for it.',
    )
    expect(messages).toContain('index.html:2 still.gif cannot become a video: it has only one picture.')
    expect(messages).toContain('index.html:3 public/painted.gif cannot become a video: it is transparent')
  })

  it('leaves everything else alone', async () => {
    const { text, output, messages } = await body(
      '<img src="./demo.gif" alt=""><video vite-ignore src="./demo.gif"></video><video src="./out/a.gif"></video>',
      {
        more: { 'out/a.gif': moving([20, 20]) },
        options: { exclude: 'out/**' },
        config: { build: { assetsInlineLimit: 0 } },
      },
    )
    expect(text).toBe(
      '<img src="demo.gif" alt=""><video  src="./demo.gif"></video><video src="a.gif"></video>',
    )
    expect(media(output)).toEqual(['a.gif', 'demo.gif'])
    expect(messages).not.toContain('cannot become a video')
  })

  it('takes the videos from the cache', async () => {
    const { build, messages } = await fixture(
      { ...files, 'index.html': html('<video src="./demo.gif"></video>') },
      FAST,
    )
    const first = await build()
    const second = await build()
    expect(second.files).toEqual(first.files)
    expect(messages.join('\n')).toContain('0 files created, 3 from cache')
  })
})

describe('scripts', () => {
  it('keep their GIF, because they probably show it in an <img>', async () => {
    const script = `import a from './a.gif'\nimport b from './b.gif?url'\nconsole.log(a, b, new URL('./c.gif', import.meta.url).href, import.meta.glob('./more/*.gif', { eager: true, query: '?url' }))`
    const files = Object.fromEntries(
      ['a.gif', 'b.gif', 'c.gif', 'more/d.gif'].map((name, i) => [name, moving([10, 10, 20 + i])]),
    )
    const { build } = await fixture({ 'index.html': page(), 'main.js': script, ...files }, FAST)
    const output = await build({ build: { assetsInlineLimit: 0 } })
    expect(media(output)).toEqual(['a.gif', 'b.gif', 'c.gif', 'd.gif'])
    expect(await output.read(/a-.*gif$/)).toEqual(files['a.gif'])
  })
})

it('puts the video into the script of a library, because nobody knows its URL', async () => {
  const script = `import a from './a.gif'\nimport b from './b.gif'\nexport const App = () => [<video src={a} loop />, <video src={b} />]`
  const { build, messages } = await fixture({ 'App.jsx': script, 'a.gif': demo, 'b.gif': glass }, FAST)
  const lib = { entry: 'App.jsx', formats: ['es' as const], fileName: 'lib' }
  const output = await build({ build: { lib, rolldownOptions: { external: [/^react/] } } })
  expect(output.files).toHaveLength(1)
  const code = await output.text(/^lib\./)
  const content = Buffer.from(/"data:video\/mp4;base64,([^"]+)"/.exec(code)![1]!, 'base64')
  expect(await about(content)).toMatchObject({ codec: 'h264', width: 96, frames: 6 })
  expect(code).toMatch(/poster: "data:image\/gif;base64,/)
  expect(messages.join('\n')).toContain('b.gif cannot become a video: it is transparent')
})

describe('without what it needs', () => {
  const files = (): Record<string, string | Uint8Array> => ({
    'index.html': html('<video src="./demo.gif"></video>'),
    'main.js': '',
    'demo.gif': demo,
  })
  const FALLBACK = '<video poster="demo.gif" src="demo.gif"></video>'

  it('shows the GIF as the poster without ffmpeg, and the build goes on', async () => {
    const { build, messages } = await fixture(files())
    const path = process.env['PATH']
    process.env['PATH'] = '/nowhere'
    try {
      expect(tidy(await (await build()).text('index.html'))).toBe(FALLBACK)
    } finally {
      process.env['PATH'] = path
    }
    expect(messages.join('\n')).toMatch(
      /index\.html:1 demo\.gif cannot become a video: ffmpeg is missing\. Install it with: .+ No browser plays a GIF in <video>, so the element shows it as its poster\.$/m,
    )
  })

  it.skipIf(process.platform === 'win32')('does the same without an encoder for H.264', async () => {
    const { build, messages, root } = await fixture(
      {
        ...files(),
        ffmpeg: `#!/bin/sh\ncase "$*" in *-encoders*) ffmpeg "$@" | grep -v libx264;; *) exec ffmpeg "$@";; esac\n`,
      },
      { ...FAST, ffmpeg: './ffmpeg' },
    )
    await chmod(path.join(root, 'ffmpeg'), 0o755)
    expect(tidy(await (await build()).text('index.html'))).toBe(FALLBACK)
    expect(messages.join('\n')).toContain('demo.gif cannot become a video: ffmpeg has no libx264.')
    // AV1 is enough for browsers that all play it.
    expect(tidy(await (await build(MODERN)).text('index.html'))).toContain('src="demo.mp4"')
  })

  it('stops for a broken GIF, unless the options say otherwise', async () => {
    const broken = { ...files(), 'demo.gif': demo.subarray(0, 4000) }
    const { build } = await fixture(broken, FAST)
    await expect(build()).rejects.toThrow('its end is missing')
    const { build: calm, messages } = await fixture(broken, { ...FAST, onError: 'warn' })
    expect(tidy(await (await calm()).text('index.html'))).toContain('poster=')
    expect(messages.join('\n')).toContain('demo.gif cannot become a video:')
  })
})

it('does not work on the same elements as squeezeImages()', async () => {
  const { build } = await fixture(
    {
      'index.html': html('<video src="./demo.gif"></video><img src="./other.gif" alt="">'),
      'main.js': '',
      'demo.gif': demo,
      'other.gif': moving([10, 20, 30, 40]),
    },
    FAST,
    [squeezeImages()],
  )
  const text = tidy(await (await build()).text('index.html'))
  expect(text).toContain(`<video ${ALL}>${SOURCES}</video>`)
  expect(text).toMatch(/<img [^>]*src="data:image\/webp;/)
})

describe('vite dev', () => {
  const serve = async (
    body: string,
    more: Record<string, string | Uint8Array> = {},
    mode = 'development',
  ) => {
    const root = await project({
      'package.json': '{}',
      'index.html': html(body),
      'main.js': '',
      'demo.gif': demo,
      'painted.gif': painted,
      ...more,
    })
    const messages: string[] = []
    const logger = createLogger('info')
    logger.info = logger.warn = logger.warnOnce = logger.error = (message) => void messages.push(message)
    const server = await createServer({
      root,
      mode,
      configFile: false,
      cacheDir: path.join(root, 'node_modules/.vite'),
      customLogger: logger,
      server: { port: 0, host: '127.0.0.1' },
      // Vite only serves files outside of the project when it is told to.
      plugins: [squeezeVideo({ cacheDir: `${root}-cache` })],
    })
    await server.listen()
    const url = server.resolvedUrls!.local[0]!
    return { root, server, messages, url, text: async (name = '') => (await fetch(url + name)).text() }
  }

  it('makes one quick video for elements with a GIF', async () => {
    const clip = '<video src="./clip.mp4"></video>'
    const { server, url, text, root, messages } = await serve(
      `<video id="a" src="./demo.gif" loop></video><video src="./painted.gif"></video><video id="b" src="./demo.gif"><source src="./clip.mp4"></video>${clip}`,
      { 'clip.mp4': await video() },
    )
    try {
      const content = await text()
      const [, src] = /<video id="a" src="(\/@fs\/[^"]+\.mp4)" loop><\/video>/.exec(content)!
      const file = Buffer.from(await (await fetch(new URL(src!, url))).arrayBuffer())
      expect(await about(file)).toMatchObject({ codec: 'h264', width: 96, frames: 6 })
      expect(content).toMatch(/<video poster="[^"]*\/painted\.gif" src="\.\/painted\.gif">/)
      expect(messages.join('\n')).toContain('painted.gif cannot become a video: it is transparent')
      // The same file, although this element cannot get sources.
      expect(content).toContain(`<video id="b" src="${src}">`)
      // Other videos do not change in dev.
      expect(content).toContain(clip)

      const changed = new Promise((resolve) => server.watcher.once('change', resolve))
      await writeFile(path.join(root, 'demo.gif'), moving([10, 10]))
      await changed
      const [, next] = /<video id="a" src="([^"]+)"/.exec(await text())!
      expect(next).not.toBe(src)
      expect(
        (await about(await readFile(next!.replace(process.platform === 'win32' ? '/@fs/' : '/@fs', ''))))
          .frames,
      ).toBe(2)
    } finally {
      await server.close()
    }
  })

  it('works in components', async () => {
    const jsx = `import demo from './demo.gif'\nexport const App = () => <video src={demo} loop />\nexport const Image = () => <img src={demo} />`
    const { server, url, text } = await serve('', { 'App.jsx': jsx })
    try {
      const code = await text('App.jsx')
      const [, src] = /from "([^"]+\.mp4[^"]*)"/.exec(code)!
      const module = await (
        await fetch(new URL(src!, url), { headers: { 'Sec-Fetch-Dest': 'script' } })
      ).text()
      expect(module).toMatch(/export default ".*demo\.mp4/)
      expect(code).toContain('demo.gif')
    } finally {
      await server.close()
    }
  })

  it('does nothing in tests of a project', async () => {
    const { server, text } = await serve('<video src="./demo.gif"></video>', {}, 'test')
    try {
      expect(await text()).toContain('<video src="./demo.gif"></video>')
    } finally {
      await server.close()
    }
  })
})
