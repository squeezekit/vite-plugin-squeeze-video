import { chmod, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { findFfmpeg } from '@squeezekit/core/ffmpeg'
import { TOO_SMALL, canBeAv1 } from '../src/encode.ts'
import type { VideoOptions } from '../src/index.ts'
import { TMP, fixture, page, type Output } from './helpers.ts'
import { SILENCE, TONE, about, frames, hdrVideo, video, type Color } from './videos.ts'

/** Soft colors, which are much smaller in AV1. */
const SOFT = 'gradients=speed=0.05:seed=3:n=6:type=spiral'
const MODERN = { build: { target: ['chrome125', 'firefox125', 'edge125'] } }
const FAST: VideoOptions = { effort: 'fast' }
/** The encoder of Ubuntu 26.04 refuses videos with a side below 64 pixels. */
const TINY = await canBeAv1((await findFfmpeg({ root: TMP }))!, { width: 16, height: 16 })

let soft: Buffer
/** Vite only copies one of several files with the same content. */
let others: Buffer[]
let small: Buffer
let wide: Buffer

beforeAll(async () => {
  const extra = ['-c:v', 'libx264', '-crf', '30', '-preset', 'veryslow', '-movflags', '+faststart']
  ;[soft, small, wide] = await Promise.all([
    video({ picture: SOFT, sound: TONE }),
    video({ extra }),
    video({ picture: SOFT, width: 1000, height: 400, seconds: 0.5 }),
  ])
  others = await Promise.all(
    [4, 5, 6].map((seed) => video({ picture: SOFT.replace('seed=3', `seed=${seed}`), sound: TONE })),
  )
})

/** The names of videos and images in the output, without the part that Vite adds. */
const media = ({ files }: Output): string[] =>
  files
    .filter((name) => /\.(?:mp4|m4v|webm|mov|webp|avif)$/.test(name))
    .map((name) => name.replace(/^assets\/|-[\w-]{8}(?=\.)/g, ''))
    .toSorted()
const html = (body: string): string => page().replace('<body>', `<body>${body}`)
/** Shorter names, so that tests can compare whole elements. */
const tidy = (text: string): string =>
  text
    .slice(text.indexOf('<body>') + 6, text.indexOf('</body>'))
    .replace(/\/assets\/([\w.-]+?)-[\w-]{8}(\.\w+)/g, '$1$2')
    .replace(/&quot;/g, "'")
    .replace(/av01[\w.]+/g, 'av01')
    .replace(/avc1[\w.]+/g, 'avc1')
const AV1 = `type="video/mp4; codecs='av01'"`
const H264 = `type="video/mp4; codecs='avc1'"`

describe('scripts', () => {
  const files = {
    'index.html': page(),
    'main.js': `import a from './a.mp4'\nimport b from './b.mp4?url'\nconsole.log(a, b, new URL('./c.mp4', import.meta.url).href, import.meta.glob('./more/*.mp4', { eager: true, query: '?url' }))`,
  }

  it('get one file that all browsers play', async () => {
    const all = {
      ...files,
      'a.mp4': soft,
      'b.mp4': others[0]!,
      'c.mp4': others[1]!,
      'more/d.mp4': others[2]!,
    }
    const { build } = await fixture(all, FAST)
    const output = await build()
    expect(media(output)).toEqual(['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'])
    expect(await about(await output.read(/a-.*mp4$/))).toMatchObject({ codec: 'h264', audio: 'aac' })
    const modern = await build(MODERN)
    expect((await about(await modern.read(/c-.*mp4$/))).codec).toBe('av1')
  })

  it('keep a file that would not get much smaller, and turn others into MP4', async () => {
    const webm = await video({ extension: 'webm', extra: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime'] })
    const { build, messages } = await fixture(
      {
        'index.html': page(),
        'main.js': `import a from './a.mp4'\nimport b from './b.webm'\nconsole.log(a, b)`,
        'a.mp4': small,
        'b.webm': webm,
      },
      { ...FAST, report: 'verbose' },
    )
    const output = await build()
    expect(media(output)).toEqual(['a.mp4', 'b.mp4'])
    expect(await output.read(/a-.*mp4$/)).toEqual(small)
    expect(messages.join()).toContain('skipped a.mp4: a new H.264 file would not be much smaller')
  })

  it.skipIf(!TINY)('can be tiny', async () => {
    // VMAF crashes for them, so nothing is measured.
    const tiny = await video({ width: 16, height: 16, extra: ['-c:v', 'libx264', '-crf', '0'] })
    const script = `import a from './a.mp4'\nconsole.log(a)`
    const { build } = await fixture(
      { 'index.html': page(), 'main.js': script, 'a.mp4': tiny },
      { ...FAST, formats: ['av1'] },
    )
    const output = await build({ build: { assetsInlineLimit: 0 } })
    expect(await about(await output.read(/mp4$/))).toMatchObject({ codec: 'av1', width: 16, height: 16 })
  })

  it('get no AV1 for Safari when a side is shorter than its decoder needs', async () => {
    const files = { 'main.js': '', 'a.mp4': await video({ picture: SOFT, width: 320, height: 62 }) }
    const body = '<video src="./a.mp4"></video>'
    const { build } = await fixture({ ...files, 'index.html': html(body) }, { ...FAST, poster: false })
    const all = await build({ build: { assetsInlineLimit: 0 } })
    expect(tidy(await all.text('index.html'))).toBe('<video width="320" height="62" src="a.mp4"></video>')
    expect((await about(await all.read(/mp4$/))).codec).toBe('h264')
    if (!TINY) return
    const modern = await build({ build: { assetsInlineLimit: 0, ...MODERN.build } })
    expect((await about(await modern.read(/mp4$/))).codec).toBe('av1')
  })

  it.skipIf(process.platform === 'win32')('stay when an older encoder cannot be so small', async () => {
    const tiny = await video({ width: 48, height: 48, extra: ['-c:v', 'libx264', '-crf', '0'] })
    const { build, root, messages } = await fixture(
      {
        'index.html': page(),
        'main.js': `import a from './a.mp4'\nconsole.log(a)`,
        'a.mp4': tiny,
        ffmpeg: `#!/bin/sh\ncase "$*" in *color=s=48x48*) exit 1;; *) exec ffmpeg "$@";; esac\n`,
      },
      { ...FAST, formats: ['av1'], ffmpeg: './ffmpeg', report: 'verbose' },
    )
    await chmod(path.join(root, 'ffmpeg'), 0o755)
    const output = await build({ build: { assetsInlineLimit: 0 } })
    // Only its index moves to the front.
    expect((await about(await output.read(/mp4$/))).codec).toBe('h264')
    expect(messages.join()).toContain(TOO_SMALL)
  })

  it('get the settings for their videos', async () => {
    const { build, messages } = await fixture(
      {
        'index.html': page(),
        'main.js': `import a from './a/x.mp4'\nimport b from './b/y.mp4'\nconsole.log(a, b)`,
        'a/x.mp4': small,
        'b/y.mp4': soft,
      },
      {
        ...FAST,
        report: 'verbose',
        videos: { 'a/*': { maxSize: 100 }, 'b/*': { sound: false, quality: 80 } },
      },
    )
    const output = await build()
    expect(await about(await output.read(/x-.*mp4$/))).toMatchObject({ width: 100, height: 56 })
    expect((await about(await output.read(/y-.*mp4$/))).audio).toBeUndefined()
    expect(messages.join('\n')).toMatch(
      // Without VMAF, as in the ffmpeg of Ubuntu, there is no score.
      /b\/y\.mp4 {2}.* H\.264, 320x180, (?:quality \d+\.\d|CRF \d+), without its sound/,
    )
  })
})

describe('HTML', () => {
  it('gets AV1, H.264, a poster and the size', async () => {
    const { build } = await fixture(
      {
        'index.html': html('<video controls src="./a.mp4" loop>No video</video>'),
        'main.js': '',
        'a.mp4': soft,
      },
      FAST,
    )
    const output = await build()
    const sound = (type: string): string => type.replace(/'"$/, `, mp4a.40.2'"`)
    expect(tidy(await output.text('index.html'))).toBe(
      `<video poster="a.webp" width="320" height="180" controls loop><source src="a.mp4" ${sound(AV1)} /><source src="a.mp4" ${sound(H264)} />No video</video>`,
    )
    expect(media(output)).toEqual(['a.mp4', 'a.mp4', 'a.webp'])
    const modern = await build(MODERN)
    expect(tidy(await modern.text('index.html'))).toBe(
      '<video poster="a.avif" width="320" height="180" controls src="a.mp4" loop>No video</video>',
    )
    expect(await sharp(await modern.read(/avif$/)).metadata()).toMatchObject({ width: 320, height: 180 })
  })

  it('removes the sound only when nobody can hear it', async () => {
    const attributes = [
      'autoplay muted loop',
      'autoplay muted controls',
      'autoplay muted id="hero"',
      'autoplay muted onclick="unmute(this)"',
      'muted',
      'autoplay',
    ]
    const { build } = await fixture(
      {
        'index.html': html(attributes.map((text) => `<video src="./a.mp4" ${text}></video>`).join('')),
        'main.js': '',
        'a.mp4': soft,
      },
      { ...FAST, poster: false, dimensions: false },
    )
    const text = tidy(await (await build()).text('index.html'))
    expect(text.split('</video>').map((part) => part.includes('mp4a'))).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      false,
    ])
  })

  it('gives small screens a smaller version', async () => {
    const { build } = await fixture(
      { 'index.html': html('<video src="./a.mp4"></video>'), 'main.js': '', 'a.mp4': wide },
      { ...FAST, small: { width: 480, screen: 500 }, poster: false, dimensions: false },
    )
    const output = await build()
    const big = 'media="(min-width: 501px)"'
    // Browsers that ignore `media` take the first one, so the large ones are in front.
    expect(tidy(await output.text('index.html'))).toBe(
      `<video><source src="a.mp4" ${AV1} ${big} /><source src="a.mp4" ${H264} ${big} /><source src="a-small.mp4" ${AV1} /><source src="a-small.mp4" ${H264} /></video>`,
    )
    const sizes = await Promise.all(
      output.files
        .filter((name) => /small/.test(name))
        .map(async (name) => about(await output.read(name)).then(({ width, height }) => [width, height])),
    )
    expect(sizes).toEqual([
      [480, 192],
      [480, 192],
    ])
  })

  it('completes the sources that an element has', async () => {
    const webm = await video({ extension: 'webm', extra: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime'] })
    const body = [
      '<video poster="data:," height="90"><source src="a.webm" type="video/webm"><source src="a.mp4" type="video/mp4"></video>',
      '<video><source src="wide.mp4" media="(min-width: 800px)"><source src="b.mp4"></video>',
      '<video><source src="a.webm" type="video/webm; codecs=av01"><source src="a.mp4"></video>',
    ]
    const { build } = await fixture(
      {
        'index.html': html(body.join('\n')),
        'main.js': '',
        'a.webm': webm,
        'b.webm': webm,
        'a.mp4': soft,
        'b.mp4': others[0]!,
        'wide.mp4': wide,
      },
      FAST,
    )
    const [first, second, third] = tidy(await (await build()).text('index.html')).split('\n')
    const [av1, h264] = [AV1, H264].map((type) => type.replace(/'"$/, `, mp4a.40.2'"`))
    expect(first).toBe(
      `<video width="160" poster="data:," height="90"><source src="a.mp4" ${av1} /><source src="a.mp4" ${h264} /><source src="a.webm" type="video/webm"></video>`,
    )
    const condition = 'media="(min-width: 800px)"'
    expect(second).toBe(
      `<video><source src="wide.mp4" ${AV1} ${condition} /><source src="wide.mp4" ${H264} ${condition} /><source src="b.mp4" ${av1} /><source src="b.mp4" ${h264} /></video>`,
    )
    expect(third).toBe(
      '<video poster="a.webp" width="320" height="180"><source src="a.webm" type="video/webm; codecs=av01"><source src="a.mp4"></video>',
    )
  })

  it('leaves elements that it must not change', async () => {
    const body = [
      '<video vite-ignore src="./a.mp4"></video>',
      '<video src="https://example.com/a.mp4"></video>',
      '<video src="missing.mp4"></video>',
      '<video></video>',
      '<audio src="./a.mp4"></audio>',
    ].join('')
    const { build, messages } = await fixture(
      { 'index.html': html(body), 'main.js': '', 'a.mp4': soft },
      { ...FAST, report: 'verbose' },
    )
    const text = tidy(await (await build()).text('index.html'))
    expect(text).toContain('<video  src="./a.mp4"></video><video src="https://example.com/a.mp4"></video>')
    expect(text).toContain('<video></video>')
    expect(text).not.toContain('<source')
    expect(messages.join('\n')).toMatch(/skipped index\.html:1 missing\.mp4/)
  })

  it('does not add a size that a style already decides', async () => {
    const body = `<video src="a.mp4" style="width: 100%"></video><video src="a.mp4" width="100" height="100"></video>`
    const { build } = await fixture(
      { 'index.html': html(body), 'main.js': '', 'a.mp4': soft },
      { ...FAST, poster: false },
    )
    const text = tidy(await (await build()).text('index.html'))
    expect(text).toContain('<video style="width: 100%"><source')
    expect(text).toContain('<video width="100" height="100"><source')
  })
})

describe('videos that stay', () => {
  it('are interlaced ones, and the report says why', async () => {
    const extra = ['-c:v', 'libx264', '-crf', '4', '-flags', '+ildct', '-x264-params', 'tff=1']
    const old = await video({ extra: ['-vf', 'setfield=tff', ...extra] })
    const { build, messages } = await fixture(
      { 'index.html': html('<video src="a.mp4"></video>'), 'main.js': '', 'a.mp4': old },
      { report: 'verbose', poster: false },
    )
    const output = await build({ build: { assetsInlineLimit: 0 } })
    expect(tidy(await output.text('index.html'))).toBe('<video width="320" height="180" src="a.mp4"></video>')
    expect(messages.join()).toContain('skipped a.mp4: it is interlaced')
  })

  it('are AV1 ones, but other browsers get H.264', async () => {
    const extra = ['-c:v', 'libsvtav1', '-preset', '10', '-crf', '50']
    const av1 = await video({ picture: SOFT, width: 640, height: 360, extra })
    const { build } = await fixture(
      { 'index.html': html('<video src="a.mp4"></video>'), 'main.js': '', 'a.mp4': av1 },
      { ...FAST, poster: false, dimensions: false },
    )
    const options = { build: { assetsInlineLimit: 0 } }
    const output = await build(options)
    expect(tidy(await output.text('index.html'))).toBe(
      `<video><source src="a.mp4" ${AV1} /><source src="a.mp4" ${H264} /></video>`,
    )
    const contents = await Promise.all(
      output.files.filter((name) => name.endsWith('mp4')).map((name) => output.read(name)),
    )
    const [same] = await Promise.all(contents.map((content) => about(content))).then((all) =>
      contents.filter((_, i) => all[i]!.codec === 'av1'),
    )
    // It only lost the wrong list that stops Safari.
    expect(same!.length).toBeLessThanOrEqual(av1.length)
    expect(await frames(same!)).toEqual(await frames(av1))
  })
})

describe('HDR videos', () => {
  const glow = (x: number, y: number): Color => [x, (x + y) / 2, y]
  const files = {
    'index.html': html('<video src="a.mp4"></video>'),
    'main.js': `import b from './b.mp4'\nconsole.log(b)`,
  }
  const options = { build: { assetsInlineLimit: 0 } }
  /** Every browser plays this one, and a new file is not smaller. */
  const tiny = { pixels: 'yuv420p', codec: ['-c:v', 'libx264', '-crf', '45', '-preset', 'veryslow'] }

  it('are replaced by ones with normal colors, also when these are larger', async () => {
    const [a, b] = await Promise.all([hdrVideo('hlg', glow, tiny), hdrVideo('pq', glow, tiny)])
    const { build, messages } = await fixture(
      { ...files, 'a.mp4': a, 'b.mp4': b },
      { ...FAST, report: 'verbose' },
    )
    const output = await build(options)
    expect(tidy(await output.text('index.html'))).toMatch(/^<video poster="a\.webp" width="320" height="180"/)
    const contents = await Promise.all(
      output.files.filter((name) => name.endsWith('mp4')).map((name) => output.read(name)),
    )
    expect(contents.some((content) => content.length > a.length)).toBe(true)
    // No original is left, because browsers would also take it on normal screens.
    for (const content of contents) expect((await about(content)).colors).toBe('tv bt709 bt709 bt709')
    expect(messages.join('\n')).toMatch(/a\.mp4 {2}.*, normal colors instead of HDR/)
  })

  it('are replaced when they are AV1', async () => {
    const codec = ['-c:v', 'libsvtav1', '-preset', '10', '-crf', '60']
    const { build } = await fixture(
      { ...files, 'main.js': '', 'a.mp4': await hdrVideo('hlg', glow, { codec }) },
      FAST,
    )
    for (const target of [{}, MODERN.build]) {
      const { files: names, read } = await build({ build: { ...options.build, ...target } })
      const contents = await Promise.all(names.filter((name) => name.endsWith('mp4')).map(read))
      const facts = await Promise.all(contents.map((content) => about(content)))
      for (const { colors } of facts) expect(colors).toBe('tv bt709 bt709 bt709')
      expect(facts.map(({ codec: name }) => name)).toContain(target === MODERN.build ? 'av1' : 'h264')
    }
  })

  it.skipIf(process.platform === 'win32')('stay when ffmpeg has no filter for them', async () => {
    const a = await hdrVideo('hlg', glow, tiny)
    const { build, messages, root } = await fixture(
      {
        ...files,
        'main.js': '',
        'a.mp4': a,
        ffmpeg: `#!/bin/sh\ncase "$*" in *-filters*) ffmpeg "$@" | grep -v ' lut3d ';; *) exec ffmpeg "$@";; esac\n`,
      },
      { ...FAST, ffmpeg: './ffmpeg', report: 'verbose' },
    )
    await chmod(path.join(root, 'ffmpeg'), 0o755)
    const output = await build(options)
    expect(tidy(await output.text('index.html'))).toBe('<video width="320" height="180" src="a.mp4"></video>')
    expect(await frames(await output.read(/mp4$/))).toEqual(await frames(a))
    expect(messages.join('\n')).toMatch(/skipped a\.mp4: it has HDR colors, and .* has no filter "lut3d"/)
  })
})

describe('without ffmpeg', () => {
  const none = { ...process.env }
  const withoutFfmpeg = async <T>(run: () => Promise<T>): Promise<T> => {
    process.env['PATH'] = '/nowhere'
    try {
      return await run()
    } finally {
      process.env['PATH'] = none['PATH']
    }
  }

  it('moves the index to the front, and says how to get more', async () => {
    const { build, messages } = await fixture(
      { 'index.html': html('<video src="./a.mp4"></video>'), 'main.js': '', 'a.mp4': soft },
      { report: 'verbose' },
    )
    const output = await withoutFfmpeg(() => build())
    expect(tidy(await output.text('index.html'))).toBe('<video src="a.mp4"></video>')
    const content = await output.read(/mp4$/)
    expect(content.indexOf('moov')).toBeLessThan(content.indexOf('mdat'))
    expect(await frames(content)).toEqual(await frames(soft))
    expect(messages.join('\n')).toMatch(
      /ffmpeg is missing, so 1 video could not get smaller\. Install it with: /,
    )
    expect(messages.join('\n')).toContain('only its index moved to the front')
  })

  it('takes everything from the cache', async () => {
    const { build, messages, root } = await fixture(
      { 'index.html': html('<video src="./a.mp4"></video>'), 'main.js': '', 'a.mp4': soft },
      FAST,
    )
    const first = await build()
    const text = await first.text('index.html')
    // Another build that has never searched for ffmpeg.
    const { build: again, messages: later } = await fixture(
      { 'index.html': html('<video src="./a.mp4"></video>'), 'main.js': '', 'a.mp4': soft },
      { ...FAST, cacheDir: path.join(root, 'node_modules/.cache/squeezekit/video') },
    )
    const second = await withoutFfmpeg(() => again())
    expect(await second.text('index.html')).toBe(text)
    expect(messages.join()).toMatch(/3 files created, 0 from cache/)
    expect(later.join()).toMatch(/0 files created, 3 from cache/)
    expect(later.join()).not.toContain('ffmpeg is missing')
  })
})

describe('public/', () => {
  const files = { 'index.html': page(), 'main.js': '' }

  it('gets a fast start', async () => {
    const { build } = await fixture({ ...files, 'public/v/a.mp4': soft, 'public/b.mp4': small }, FAST)
    const output = await build()
    const content = await output.read('v/a.mp4')
    expect(content.indexOf('moov')).toBeLessThan(content.indexOf('mdat'))
    expect(await frames(content)).toEqual(await frames(soft))
    expect(await output.read('b.mp4')).toEqual(small)
  })

  it('can be encoded, and stays the same with `false`', async () => {
    const { build } = await fixture({ ...files, 'public/a.mp4': soft }, { ...FAST, public: 'encode' })
    const content = await (await build()).read('a.mp4')
    expect(await about(content)).toMatchObject({ codec: 'h264', audio: 'aac' })
    expect(content.length).toBeLessThan(soft.length / 2)
    const off = await fixture({ ...files, 'public/a.mp4': soft }, { public: false })
    expect(await (await off.build()).read('a.mp4')).toEqual(soft)
  })
})

describe('a build', () => {
  it('stops for a file that cannot be read, or warns', async () => {
    const files = {
      'index.html': page(),
      'main.js': `import a from './a.mp4'\nconsole.log(a)`,
      'a.mp4': Buffer.alloc(9000, 'no video'),
    }
    const { build } = await fixture(files)
    await expect(build()).rejects.toThrow(/Cannot change the video a\.mp4: /)
    const patient = await fixture(files, { onError: 'warn' })
    expect(media(await patient.build())).toEqual(['a.mp4'])
    expect(patient.messages.join()).toContain('Cannot change the video a.mp4: ')
  })

  it('creates the same files again, and leaves those of another instance', async () => {
    const files = { 'index.html': html('<video src="a.mp4"></video>'), 'main.js': '', 'a.mp4': soft }
    const one = await (await fixture(files, FAST)).build()
    const two = await (await fixture(files, [FAST, { ...FAST, quality: 50 }])).build()
    expect(two.files).toEqual(one.files)
    expect(await two.text('index.html')).toBe(await one.text('index.html'))
  })

  it('does nothing with SQUEEZEKIT_VIDEO_DISABLE', async () => {
    process.env['SQUEEZEKIT_VIDEO_DISABLE'] = '1'
    try {
      const files = { 'index.html': html('<video src="a.mp4"></video>'), 'main.js': '', 'a.mp4': soft }
      expect(await (await (await fixture(files)).build()).read(/mp4$/)).toEqual(soft)
    } finally {
      delete process.env['SQUEEZEKIT_VIDEO_DISABLE']
    }
  })

  it('removes a silent sound track', async () => {
    const quiet = await video({ picture: SOFT, sound: SILENCE })
    const files = {
      'index.html': html('<video src="a.mp4" controls></video>'),
      'main.js': '',
      'a.mp4': quiet,
    }
    const output = await (await fixture(files, FAST)).build()
    expect((await about(await output.read(/mp4$/))).audio).toBeUndefined()
  })

  it('uses the new content of a file', async () => {
    const files = { 'index.html': html('<video src="a.mp4"></video>'), 'main.js': '', 'a.mp4': soft }
    const { build, root } = await fixture(files, FAST)
    const before = await (await build()).text('index.html')
    await writeFile(path.join(root, 'a.mp4'), await video({ picture: SOFT, width: 200, height: 100 }))
    const after = await (await build()).text('index.html')
    expect(after).not.toBe(before)
    expect(after).toContain('width="200" height="100"')
    expect((await readFile(path.join(root, 'a.mp4'))).length).toBeGreaterThan(0)
  })
})
