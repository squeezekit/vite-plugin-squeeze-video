import { chmod } from 'node:fs/promises'
import path from 'node:path'
import { findFfmpeg, type Ffmpeg } from '@squeezekit/core/ffmpeg'
import sharp from 'sharp'
import { createServer } from 'vite'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { alphaLayer, isVisible, withAlpha } from '../src/alpha.ts'
import { analyze, type Analysis } from '../src/analyze.ts'
import { FORMATS, encode, encodeClear, withFilters, withFolder } from '../src/encode.ts'
import { joinHevc } from '../src/hevc.ts'
import squeezeVideo, { type VideoOptions } from '../src/index.ts'
import { boxesIn, readMovie } from '../src/mp4.ts'
import { lookOf, planJob, reasonToKeep, type ClearFormat } from '../src/plan.ts'
import { chooseQuality } from '../src/search.ts'
import { tryVideo } from '../src/tools.ts'
import { NOTHING, RED, gif, painted } from './gifs.ts'
import { TMP, ffmpeg as run, fixture, page, project, type Files, type Output } from './helpers.ts'
import { GLASS_VP9, ORANGE, TONE, about, clearPicture, clearVideo, hdrVideo, saved, video } from './videos.ts'

const FAST: VideoOptions = { effort: 'fast' }
/** The Windows computers of GitHub need more than half a minute. */
const SLOW = { timeout: 120_000 }
/** All of these browsers show transparent VP9. */
const MODERN = { build: { target: ['chrome125', 'firefox125', 'edge125'], assetsInlineLimit: 0 } }
const FILES = { build: { assetsInlineLimit: 0 } }

let ffmpeg: Ffmpeg
let glass: Buffer
/** What the plugin makes of it for Safari. */
let hevc: Buffer
/** Whether this ffmpeg shows the transparency of HEVC. */
let readsHevc: boolean

const look = async (file: string): Promise<Analysis> =>
  withAlpha(file, await analyze(ffmpeg, file), (alpha) => isVisible(ffmpeg, file, alpha))

const make = async (content: Uint8Array, format: ClearFormat, extension = 'mov'): Promise<Buffer> => {
  const file = await saved(content, extension)
  const analysis = await look(file)
  const settings = { effort: 'fast', sound: 'auto' } as const
  const job = planJob(analysis, lookOf(analysis, false), format, settings, false)
  return encode(ffmpeg, file, job, FORMATS[format].usual)
}

beforeAll(async () => {
  ffmpeg = (await findFfmpeg({ root: TMP }))!
  glass = await clearVideo()
  hevc = await make(glass, 'hevc')
  const messages = await ffmpeg.run(['-i', await saved(hevc), '-frames:v', '1', '-f', 'null', '-'])
  readsHevc = /wrapped_avframe, yuva420p/.test(messages)
})

/** The pixel at a place, in a picture that is 160 pixels wide. */
const at = (picture: Uint8Array, x: number, y: number): number[] => [
  ...picture.subarray((y * 160 + x) * 4).subarray(0, 4),
]

/** A circle around (50, 45). It is opaque up to 30 pixels from there, and not visible from 34 on. */
function expectCircle(picture: Uint8Array): void {
  expect(picture).toHaveLength(160 * 90 * 4)
  const [red, green, blue, alpha] = at(picture, 50, 45) as [number, number, number, number]
  for (const [i, value] of [red, green, blue].entries()) {
    expect(Math.abs(value - ORANGE[i]!)).toBeLessThan(8)
  }
  expect(alpha).toBeGreaterThan(250)
  for (const [x, y] of [
    [2, 2],
    [120, 45],
    [50, 86],
  ] as const) {
    expect(at(picture, x, y)[3]).toBeLessThan(6)
  }
  // The edge has the color of the circle, and not of what is hidden next to it.
  const edge = Array.from({ length: 90 }, (_, y) => at(picture, 50, y)).filter(
    ([, , , value]) => value! > 40 && value! < 215,
  )
  expect(edge.length).toBeGreaterThan(3)
  for (const [r, , b] of edge) {
    expect(r).toBeGreaterThan(225)
    expect(b).toBeLessThan(60)
  }
}

describe('new files', () => {
  it('for Chrome and Firefox are VP9 with the same transparency', async () => {
    const content = await make(glass, 'vp9')
    expect(await about(content, 'webm')).toMatchObject({ codec: 'vp9', width: 160, height: 90, frames: 30 })
    expectCircle(await clearPicture(content, 'webm'))
    // Players need the index to jump, so it comes before the pictures.
    expect(content.indexOf(Buffer.from('1c53bb6b', 'hex'))).toBeLessThan(
      content.indexOf(Buffer.from('1f43b675', 'hex')),
    )
  })

  it('for Safari are HEVC with a second layer', async ({ skip }) => {
    expect(await about(hevc)).toMatchObject({ codec: 'hevc', width: 160, height: 90, frames: 30 })
    expect(await alphaLayer(await saved(hevc))).toBe('hvc1')
    // Players that know nothing about the second layer show the first one.
    const names = boxesIn(hevc, 0, hevc.length)!.map(({ name }) => name)
    expect(names).toEqual(['ftyp', 'moov', 'mdat'])
    if (!readsHevc) skip()
    expectCircle(await clearPicture(hevc, 'mp4'))
  })

  it('get the colors of the edge in all hidden parts', async () => {
    // The usual decoder shows what is there. The original has a strong blue.
    const file = await saved(await make(glass, 'vp9'), 'webm')
    const one = ['-i', file, '-frames:v', '1', '-vf', 'format=rgb24', '-f', 'rawvideo', 'pipe:1']
    const picture = run(one)
    for (const [x, y] of [
      [2, 2],
      [90, 45],
      [155, 85],
    ] as const) {
      const [red, , blue] = picture.subarray((y * 160 + x) * 3)
      expect(red).toBeGreaterThan(200)
      expect(blue).toBeLessThan(70)
    }
  })

  it('are the same each time', async () => {
    expect((await make(glass, 'hevc')).equals(hevc)).toBe(true)
    const [one, other] = await Promise.all([make(glass, 'vp9'), make(glass, 'vp9')])
    expect(one.equals(other)).toBe(true)
  })

  it.each<[string, string, string[]]>([
    ['ProRes', 'mov', ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le']],
    ['PNG', 'mov', ['-c:v', 'png', '-pix_fmt', 'rgba']],
    ['VP9', 'webm', GLASS_VP9],
    ['VP8', 'webm', ['-c:v', 'libvpx', '-pix_fmt', 'yuva420p', '-b:v', '4M', '-auto-alt-ref', '0']],
  ])('keep the transparency of %s', async (_, extension, extra) => {
    const content = await make(await clearVideo({ extension, extra }), 'vp9', extension)
    expectCircle(await clearPicture(content, 'webm'))
  })

  it('do not depend on a mark that Safari ignores', async ({ skip }) => {
    if (!readsHevc) skip()
    // Tools from Apple say that the colors are premultiplied, also when they are not.
    const marked = Buffer.from(hevc)
    const message = Buffer.from('4e01a504', 'hex')
    const place = marked.indexOf(message) + message.length
    expect(marked[place]).toBe(0)
    marked[place] = 0x10
    expect(await alphaLayer(await saved(marked))).toBe('hvc1')
    const [one, other] = await Promise.all([hevc, marked].map((file) => make(file, 'vp9', 'mp4')))
    expect(one!.equals(other!)).toBe(true)
    expectCircle(await clearPicture(other!, 'webm'))
  })

  it('refuse two videos that do not belong together', async () => {
    const file = await saved(glass, 'mov')
    const analysis = await look(file)
    const settings = { effort: 'fast', sound: false } as const
    const encoded = async (maxSize: number | false, keyEvery?: number): Promise<Buffer[]> => {
      const size = lookOf(analysis, maxSize)
      const job = planJob(analysis, size, 'hevc', settings, false)
      return withFolder((folder) =>
        withFilters(size, async (filters) => {
          const inputs = ['-i', `file:${file}`]
          const request = { inputs, graph: `[0:V:0]${filters}` }
          const own = { ...job, keyEvery: keyEvery ?? job.keyEvery }
          const files = await encodeClear(ffmpeg, own, 28, request, folder)
          const { readFile } = await import('node:fs/promises')
          return Promise.all(files.map((name) => readFile(name)))
        }),
      )
    }
    const [[color, mask], [, small], [, short]] = await Promise.all([
      encoded(false),
      encoded(80),
      encoded(false, 7),
    ])
    const join = (one: Buffer, other: Buffer) => () => joinHevc(readMovie(one), readMovie(other))
    expect(join(color!, mask!)).not.toThrow()
    expect(join(color!, small!)).toThrow('two videos that do not fit')
    expect(join(color!, short!)).toThrow('two videos that do not fit')
  })
})

describe('the analysis', () => {
  it('finds files that only could be transparent', async () => {
    const solid = await look(await saved(await clearVideo({ outside: 255 }), 'mov'))
    expect(solid).toMatchObject({ transparent: false })
    expect(solid.alpha).toBeUndefined()
    expect(reasonToKeep(solid)).toBeUndefined()
    // One picture is enough.
    const file = await look(await saved(glass, 'mov'))
    expect(file).toMatchObject({ transparent: true, alpha: {} })
    expect(reasonToKeep(file)).toMatch(/^it is transparent, and no single file/)
    expect(reasonToKeep(file, true)).toBeUndefined()
  })

  it('finds the second layer of HEVC, and needs no ffmpeg for it', async () => {
    const plain = await video({ extra: ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=1'] })
    expect(await alphaLayer(await saved(plain))).toBeUndefined()
    expect(await alphaLayer(await saved(glass, 'mov'))).toBeUndefined()
    expect(await alphaLayer(await saved(Buffer.from('nothing')))).toBeUndefined()
    // An old result in the cache says that it is not transparent.
    const old = { codec: 'hevc', transparent: false } as Analysis
    const file = await saved(hevc)
    expect(await withAlpha(file, old, async () => true)).toMatchObject({ transparent: true })
    expect(await withAlpha(await saved(plain), old, async () => true)).toEqual(old)
    // An old ffmpeg cannot read the layer.
    const failed = await withAlpha(file, old, () => Promise.reject(new Error('no planes')))
    expect(reasonToKeep(failed, true)).toBe('it is transparent, and ffmpeg cannot read that')
  })

  it('measures the quality of the edges too', SLOW, async () => {
    if (!ffmpeg.filters.has('libvmaf')) return
    /** Changes the new files before they are measured. */
    const spoiled = (filter: string): Ffmpeg => ({
      ...ffmpeg,
      run: (args, onData) =>
        ffmpeg.run(
          args.map((arg) =>
            arg.includes('libvmaf') ? arg.replace('[0:V:0]', `[0:V:0]format=gbrap,${filter},`) : arg,
          ),
          onData,
        ),
    })
    const score = async (filter: string, content = glass): Promise<number> => {
      const file = await saved(content, 'mov')
      const analysis = await look(file)
      const job = planJob(analysis, lookOf(analysis, false), 'vp9', { effort: 'fast', sound: false }, true)
      return (await chooseQuality(spoiled(filter), file, job, 1, 100)).score!
    }
    const good = await score('null')
    expect(good).toBeGreaterThan(94)
    // Nothing is transparent, and then everything is a little.
    expect(await score('lutrgb=a=255')).toBeLessThan(good - 20)
    expect(await score(`lutrgb=a='val*0.7'`)).toBeLessThan(good - 5)
    // Only a bright page shows mistakes around something black.
    const black = await clearVideo({ extra: ['-vf', 'format=gbrap,lutrgb=r=0:g=0:b=0', '-c:v', 'qtrle'] })
    expect(await score('null', black)).toBeGreaterThan(94)
    expect(await score('lutrgb=a=255', black)).toBeLessThan(80)
  })
})

/** The elements of a page, without the parts of names that Vite adds. */
const tidy = (text: string): string =>
  text
    .slice(text.indexOf('<body>') + 6, text.indexOf('</body>'))
    .replace(/\/assets\/([\w.-]+?)-[\w-]{8}(\.\w+)/g, '$1$2')
    .replace(/&quot;/g, "'")
    .replace(/avc1[\w.]+/g, 'avc1')
    .replace(/av01[\w.]+/g, 'av01')
const media = ({ files }: Output): string[] =>
  files
    .filter((name) => /\.(?:mp4|mov|webm|gif|webp|avif)$/.test(name))
    .map((name) => name.replace(/^assets\/|-[\w-]{8}(?=\.)/g, ''))
    .toSorted()
const html = (body: string): string => page().replace('<body>', `<body>${body}`)
const SAFARI = (name = 'a', sound = ''): string =>
  `<source src="${name}.mp4" type="video/quicktime; codecs='hvc1${sound}'" />`
const OTHERS = (name = 'a', sound = ''): string =>
  `<source src="${name}.webm" type="video/webm; codecs='vp9${sound}'" />`

describe('pages', () => {
  const built = async (body: string, files: Files, options: VideoOptions = {}, config: object = FILES) => {
    const { build, messages, root } = await fixture(
      { 'index.html': html(body), 'main.js': '', ...files },
      { ...FAST, report: 'verbose', ...options },
    )
    const output = await build(config)
    const text = tidy(await output.text('index.html'))
    return { output, text, build, root, messages: messages.join('\n') }
  }

  it('get a file for Safari, and then one for all others', async () => {
    const { output, text, messages } = await built('<video src="./a.mov" loop></video>', { 'a.mov': glass })
    expect(text).toBe(`<video poster="a.webp" width="160" height="90" loop>${SAFARI()}${OTHERS()}</video>`)
    // The original is not needed anymore.
    expect(media(output)).toEqual(['a.mp4', 'a.webm', 'a.webp'])
    expect(await alphaLayer(await saved(await output.read(/mp4$/)))).toBeDefined()
    expectCircle(await clearPicture(await output.read(/webm$/), 'webm'))
    const poster = await sharp(await output.read(/webp$/))
      .raw()
      .toBuffer({ resolveWithObject: true })
    expect(poster.info).toMatchObject({ width: 160, height: 90, channels: 4 })
    expectCircle(new Uint8Array(poster.data))
    expect(messages).toMatch(/a\.mov .* (?:HEVC|VP9), 160x90, .*transparent/)
  })

  it('get sound that both files can contain', SLOW, async () => {
    const mov = await clearVideo({ sound: TONE, extra: ['-c:v', 'qtrle', '-c:a', 'pcm_s16le'] })
    const { output, text } = await built('<video src="./a.mov" controls></video>', { 'a.mov': mov })
    expect(text).toContain(SAFARI('a', ', mp4a.40.2') + OTHERS('a', ', opus'))
    expect((await about(await output.read(/mp4$/))).audio).toBe('aac')
    expect((await about(await output.read(/webm$/), 'webm')).audio).toBe('opus')
    const { text: quiet } = await built('<video src="./a.mov" autoplay muted></video>', { 'a.mov': mov })
    expect(quiet).toContain(SAFARI() + OTHERS())
  })

  it('get one file when no browser is Safari, and scripts do too', async () => {
    const files = { 'a.mov': glass, 'main.js': `import a from './a.mov'\nconsole.log(a)` }
    const { output, text } = await built('<video src="./a.mov"></video>', files, {}, MODERN)
    expect(text).toBe('<video poster="a.avif" width="160" height="90" src="a.webm"></video>')
    expect(media(output)).toEqual(['a.avif', 'a.webm'])
    expect(await output.text(/js$/)).toMatch(/a-[\w-]{8}\.webm/)
  })

  it('keep the original in scripts, because they only get one file', async () => {
    const files = { 'a.mov': glass, 'main.js': `import a from './a.mov'\nconsole.log(a)` }
    const { output, messages } = await built('', files)
    expect(media(output)).toEqual(['a.mov'])
    expect(messages).toContain(
      'skipped a.mov: it is transparent, and no single file shows that in all browsers',
    )
  })

  it('get small versions for all browsers', async () => {
    const mov = await clearVideo({ width: 320, height: 180, seconds: 0.3 })
    const small = { small: { width: 160, screen: 500 }, poster: false, dimensions: false }
    const { text } = await built('<video src="./a.mov"></video>', { 'a.mov': mov }, small)
    const large = ' media="(min-width: 501px)" />'
    expect(text).toBe(
      `<video>${SAFARI().replace(' />', large)}${OTHERS().replace(' />', large)}${SAFARI('a-small')}${OTHERS('a-small')}</video>`,
    )
  })

  it('keep an original that is small already, and add the other file', async () => {
    const webm = await clearVideo({ extension: 'webm', extra: [...GLASS_VP9, '-crf', '55'] })
    const { output, text } = await built('<video src="./a.webm"></video>', { 'a.webm': webm })
    expect(text).toContain(`${SAFARI()}<source src="a.webm" type="video/webm" /></video>`)
    expect(await output.read(/webm$/)).toEqual(webm)
  })

  it('never lose the transparency of HEVC', async ({ skip }) => {
    // The usual way to write this by hand. Before, both got a background.
    const files = { 'a.mp4': hevc, 'a.webm': await clearVideo({ extension: 'webm', extra: GLASS_VP9 }) }
    const body = `<video><source src="./a.mp4" type='video/mp4; codecs="hvc1"'><source src="./a.webm"></video>`
    const { output, text, messages } = await built(body, files, { poster: false, dimensions: false })
    expect(text).not.toMatch(/avc1|av01/)
    if (!readsHevc) {
      expect(messages).toContain('skipped a.mp4: it is transparent, and ffmpeg cannot read that')
      skip()
    }
    expect(text).toBe(`<video>${SAFARI()}${OTHERS()}<source src="a.webm"></video>`)
    expect(await alphaLayer(await saved(await output.read(/mp4$/)))).toBeDefined()
  })

  it('leave elements alone when only some of their sources are transparent', async () => {
    const files = {
      'a.webm': await clearVideo({ extension: 'webm', extra: GLASS_VP9 }),
      'b.mp4': await video(),
    }
    const sources = '<source src="./a.webm" type="video/webm"><source src="./b.mp4" type="video/mp4">'
    const { text, messages } = await built(`<video>${sources}</video>`, files)
    expect(text).toBe(`<video width="320" height="180">${sources.replaceAll('./', '')}</video>`)
    expect(messages).toContain('skipped index.html:1: only some of its sources are transparent')
  })

  it('get the size of the options, and work with the plugin twice', async () => {
    const { build } = await fixture(
      { 'index.html': html('<video src="./a.mov"></video>'), 'main.js': '', 'a.mov': glass },
      [{ include: '**/*.mp4' }, { ...FAST, poster: false, maxSize: 80 }, FAST],
    )
    const output = await build(FILES)
    // The second one changes the element, and the third one does not know its files.
    expect(tidy(await output.text('index.html'))).toBe(
      `<video width="80" height="46">${SAFARI()}${OTHERS()}</video>`,
    )
    expect(media(output)).toEqual(['a.mp4', 'a.webm'])
    expect(await about(await output.read(/mp4$/))).toMatchObject({ codec: 'hevc', width: 80, height: 46 })
  })

  it('leave files in public/ and in libraries as they are, because these have one name', async () => {
    const files = {
      'public/a.mp4': hevc,
      'App.jsx': `import a from './b.mov'\nexport const App = () => <video src={a} />`,
      'b.mov': glass,
    }
    const { build } = await fixture(
      { ...files, 'index.html': page(), 'main.js': '' },
      { ...FAST, public: 'encode' },
    )
    expect(await alphaLayer(await saved(await (await build()).read('a.mp4')))).toBeDefined()
    const lib = { entry: 'App.jsx', formats: ['es' as const], fileName: 'lib' }
    const only = { lib, copyPublicDir: false, rolldownOptions: { external: [/^react/] } }
    const code = await (await build({ build: only })).text(/^lib\./)
    const [, content] = /"data:video\/quicktime;base64,([^"]+)"/.exec(code)!
    // Only its index moves to the front.
    const file = await saved(Buffer.from(content!, 'base64'), 'mov')
    expect(await look(file)).toMatchObject({ codec: 'qtrle', transparent: true })
  })

  it('show other files as before when they only could be transparent', async () => {
    const mov = await clearVideo({ outside: 255 })
    const { text } = await built('<video src="./a.mov"></video>', { 'a.mov': mov }, { formats: ['h264'] })
    expect(text).toBe('<video poster="a.webp" width="160" height="90" src="a.mp4"></video>')
  })

  it('leave HDR and tiny videos alone', async () => {
    const extra = [
      '-vf',
      'format=yuva444p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084',
    ]
    const hdr = await clearVideo({ extra: [...extra, '-c:v', 'prores_ks', '-profile:v', '4444'] })
    const tiny = await clearVideo({ width: 12, height: 12, seconds: 0.2, outside: 90 })
    const body = '<video src="./a.mov"></video><video src="./b.mov"></video>'
    const { text, messages } = await built(body, { 'a.mov': hdr, 'b.mov': tiny }, { poster: false })
    expect(text).toMatch(/^<video [^>]*src="a\.mov"><\/video><video [^>]*src="b\.mov"><\/video>$/)
    expect(messages).toContain('skipped a.mov: it is transparent and has HDR colors')
    expect(messages).toContain('skipped b.mov: it is transparent, and too small for the encoder')
    // An HDR video without transparency is something else.
    const analysis = await look(await saved(await hdrVideo('pq', () => [0.5, 0.5, 0.5])))
    expect(reasonToKeep(analysis)).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('stay as they are when one encoder is missing', async () => {
    for (const encoder of ['libx265', 'libvpx-vp9']) {
      const files = {
        'a.mov': glass,
        'b.gif': spinner,
        ffmpeg: `#!/bin/sh\ncase "$*" in *-encoders*) ffmpeg "$@" | grep -v ${encoder};; *) exec ffmpeg "$@";; esac\n`,
      }
      const body = '<video src="./a.mov"></video><video src="./b.gif"></video>'
      const { build, messages, root } = await fixture(
        { 'index.html': html(body), 'main.js': '', ...files },
        { ...FAST, report: 'verbose', ffmpeg: './ffmpeg', poster: false, dimensions: false },
      )
      await chmod(path.join(root, 'ffmpeg'), 0o755)
      const output = await build(FILES)
      expect(tidy(await output.text('index.html'))).toBe(
        '<video src="a.mov"></video><video poster="b.gif" src="b.gif"></video>',
      )
      expect(media(output)).toEqual(['a.mov', 'b.gif'])
      const all = messages.join('\n')
      expect(all.match(/so transparent videos stay as they are/g)).toHaveLength(1)
      expect(all).toContain(`skipped a.mov: it is transparent, and ffmpeg has no ${encoder}`)
      expect(all).toContain(`b.gif cannot become a video: it is transparent, and ffmpeg has no ${encoder}`)
    }
  })

  it('take the files from the cache, also without ffmpeg', async () => {
    const { build, messages } = await fixture(
      { 'index.html': html('<video src="./a.mov"></video>'), 'main.js': '', 'a.mov': glass },
      FAST,
    )
    const first = await build(FILES)
    const before = process.env['PATH']
    process.env['PATH'] = '/nowhere'
    try {
      expect((await build(FILES)).files).toEqual(first.files)
    } finally {
      process.env['PATH'] = before
    }
    expect(messages.join('\n')).toContain('0 files created, 3 from cache')
  })
})

/** A red bar that comes and goes, with holes around it. */
const spinner = gif({
  width: 65,
  height: 47,
  pictures: [10, 30, 5, 120].map((delay, i) => ({
    delay,
    disposal: 2,
    transparent: NOTHING,
    pixel: (x) => (x >= i * 12 && x < i * 12 + 12 ? RED : NOTHING),
  })),
})

describe('GIF files', () => {
  it('become two videos with the same holes and the same times', async () => {
    const { build, messages } = await fixture(
      { 'index.html': html('<video src="./b.gif" loop></video>'), 'main.js': '', 'b.gif': spinner },
      FAST,
    )
    const output = await build(FILES)
    expect(tidy(await output.text('index.html'))).toBe(
      `<video poster="b.webp" width="66" height="48" loop>${SAFARI('b')}${OTHERS('b')}</video>`,
    )
    expect(messages.join('\n')).not.toContain('cannot become a video')
    const { execFileSync } = await import('node:child_process')
    for (const extension of ['mp4', 'webm'] as const) {
      const content = await output.read(new RegExp(`${extension}$`))
      const show = ['-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0']
      const file = await saved(content, extension)
      const rows = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', ...show, file])
      const times = rows.toString().trim().split('\n')
      // ffprobe 8 writes one more comma.
      const numbers = times.map((row) => row.split(',').slice(0, 2).map(Number))
      expect(numbers.map((row) => row.map((value) => Math.round(value * 100)))).toEqual([
        [0, 10],
        [10, 30],
        [40, 5],
        [45, 120],
      ])
    }
    const picture = await clearPicture(await output.read(/webm$/), 'webm')
    const pixel = (x: number, y: number) => picture.subarray((y * 66 + x) * 4).subarray(0, 4)
    expect(pixel(5, 20)[3]).toBeGreaterThan(250)
    expect(pixel(5, 20)[0]).toBeGreaterThan(240)
    // The last column was added, because videos need an even size.
    for (const [x, y] of [
      [20, 20],
      [65, 47],
    ] as const)
      expect(pixel(x, y)[3]).toBeLessThan(6)
  })

  it('stay as the poster when ffmpeg paints a color into the holes', async () => {
    const { build, messages } = await fixture(
      { 'index.html': html('<video src="./b.gif"></video>'), 'main.js': '', 'b.gif': painted },
      FAST,
    )
    expect(tidy(await (await build(FILES)).text('index.html'))).toBe(
      '<video poster="b.gif" src="b.gif"></video>',
    )
    expect(messages.join('\n')).toContain(
      'b.gif cannot become a video: it is transparent in a way that ffmpeg does not see. No browser plays a GIF in <video>, so the element shows it as its poster. Use <img> for it.',
    )
  })

  it('become two quick videos in dev', async () => {
    const root = await project({
      'package.json': '{}',
      'main.js': '',
      'b.gif': spinner,
      'index.html': html('<video src="./b.gif" loop></video><video src="./b.gif"><p>Old</p></video>'),
    })
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent' as const,
      cacheDir: path.join(root, 'node_modules/.vite'),
      server: {
        port: 0,
        host: '127.0.0.1',
      },
      plugins: [squeezeVideo()],
    })
    await server.listen()
    try {
      const url = server.resolvedUrls!.local[0]!
      const text = (await (await fetch(url)).text()).replaceAll('&quot;', "'")
      const [, mp4, webm] =
        /<video loop><source src="([^"]+\.mp4)" type="video\/quicktime; codecs='hvc1'" \/><source src="([^"]+\.webm)" type="video\/webm; codecs='vp9'" \/><\/video>/.exec(
          text,
        )!
      const load = async (name: string): Promise<Response> => fetch(new URL(name, url))
      expect((await load(webm!)).headers.get('content-type')).toBe('video/webm')
      const content = Buffer.from(await (await load(mp4!)).arrayBuffer())
      expect(await about(content)).toMatchObject({ codec: 'hevc', width: 66, frames: 4 })
    } finally {
      await server.close()
    }
  })
})

it('can be tried without a build', async () => {
  const file = await saved(glass, 'mov')
  const { bytes, seconds, format, reason } = await tryVideo(ffmpeg, file, true)
  expect(reason).toBeUndefined()
  expect(seconds).toBe(1)
  expect(format).toBe('VP9')
  expect(bytes / (await make(glass, 'vp9')).length).toBeCloseTo(1, 0)
})
