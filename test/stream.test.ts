import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { build as viteBuild, type InlineConfig, type Rolldown } from 'vite'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { CUTS, cutMovie } from '../src/fragments.ts'
import squeezeVideo, { type VideoOptions } from '../src/index.ts'
import { TMP, ffmpeg, fixture, page, type Files, type Output } from './helpers.ts'
import { TONE, clearVideo, frames, hdrVideo, saved, video } from './videos.ts'

/** Tests share what they encode. */
const CACHE = path.join(TMP, `streams-${randomUUID().slice(0, 8)}`)
const FAST: VideoOptions = { effort: 'fast', cacheDir: CACHE, poster: false, dimensions: false }
const STREAMING: VideoOptions = { ...FAST, report: 'verbose', streaming: { minSeconds: 3 } }
/** Without Safari, only H.264 is needed, which is faster. */
const MODERN = ['chrome125', 'firefox125', 'edge125']
/** Noise needs much data, so that several sizes make sense. */
const NOISE = ['-vf', 'noise=alls=40:allf=t+u', '-c:v', 'libx264', '-crf', '12', '-preset', 'ultrafast']
const SOFT = 'gradients=speed=0.05:seed=3:n=6:type=spiral'
const HLS = 'application/vnd.apple.mpegurl'

let film: Buffer
beforeAll(async () => {
  film = await video({ width: 854, height: 480, rate: 10, seconds: 5, sound: TONE, extra: NOISE })
})

const html = (body: string): string => page().replace('<body>', `<body>${body}`)
const pageWith = (body: string, files: Files = {}): Files => ({
  'index.html': html(body),
  'main.js': '',
  'a.mp4': film,
  ...files,
})
/** The URL and the type of each source, with short names. */
const sourcesOf = (text: string): string[] =>
  [...text.matchAll(/<source src="([^"]+)" type="([^"]+)"([^>]*)>/g)].map(
    ([, src, type, rest]) =>
      `${path.posix.basename(src!).replace(/-[\w-]{8}\./, '.')} ${type!
        .replace(HLS, 'HLS')
        .replace(/&quot;/g, '')
        .replace(/(av01|avc1)[\w.]+/, '$1')}${rest!.replace(' /', '')}`,
  )
const ALL = [
  'a.m3u8 HLS; codecs=av01, mp4a.40.2',
  'a.m3u8 HLS; codecs=avc1, mp4a.40.2',
  'a.mp4 video/mp4; codecs=av01, mp4a.40.2',
  'a.mp4 video/mp4; codecs=avc1, mp4a.40.2',
]

interface Variant {
  line: Record<string, string>
  /** The playlist, from the folder of the output. */
  list: string
  text: string
  /** All parts together, which is a normal file again. */
  content: Buffer
  parts: { seconds: number; bytes: number }[]
}

/** Reads a stream like a player: from the URL of its playlist to its last part. */
async function play(playlist: string, read: (name: string) => Promise<Buffer>): Promise<Variant[]> {
  const near = (from: string, url: string): string => path.posix.join(path.posix.dirname(from), url)
  const lines = (await read(playlist)).toString().trim().split('\n')
  expect(lines[0]).toBe('#EXTM3U')
  const variants: Variant[] = []
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const list = near(playlist, lines[i + 1]!)
    const text = (await read(list)).toString()
    const names = text.split('\n').filter((name) => name && !name.startsWith('#'))
    const parts = await Promise.all(names.map((name) => read(near(list, name))))
    const seconds = [...text.matchAll(/^#EXTINF:([\d.]+),$/gm)].map(([, value]) => Number(value))
    expect(seconds).toHaveLength(names.length)
    const head = await read(near(list, /URI="(.+)"/.exec(text)![1]!))
    variants.push({
      line: Object.fromEntries(
        [...line.matchAll(/([A-Z-]+)=("[^"]*"|[^,]+)/g)].map(([, name, value]) => [name!, value!]),
      ),
      list,
      text,
      content: Buffer.concat([head, ...parts]),
      parts: parts.map((part, n) => ({ seconds: seconds[n]!, bytes: part.length })),
    })
  }
  return variants
}

const playlists = ({ files }: Pick<Output, 'files'>): string[] =>
  files.filter((name) => /^[^/]+\/[^/]+\.m3u8$/.test(name)).toSorted()
/** Without the time, which ffmpeg counts in another way for parts. */
const pictures = async (content: Buffer): Promise<string[]> =>
  (await frames(content)).filter((line) => line.startsWith('0,')).map((line) => line.split(',').at(-1)!)

/** Several qualities of several videos take their time on a busy computer. */
const SLOW = { timeout: 120_000 }

describe('a long video', SLOW, () => {
  it('gets playlists before its files, and players find all parts', async () => {
    const { build, messages } = await fixture(pageWith('<video controls src="./a.mp4"></video>'), STREAMING)
    const output = await build()
    const text = await output.text('index.html')
    expect(sourcesOf(text)).toEqual(ALL)

    const used = new Set(['index.html', ...text.matchAll(/assets\/[^"]+/g)].map(String))
    const mp4 = output.files.filter((name) => /^assets\/a-.*mp4$/.test(name))
    const originals = await Promise.all(mp4.map(async (name) => pictures(await output.read(name))))
    for (const name of playlists(output)) {
      const variants = await play(name, (file) => (used.add(file), output.read(file)))
      expect(variants.map(({ line }) => line['RESOLUTION'])).toEqual(['640x360', '854x480'])
      // The largest one shows exactly the same pictures as one of the files.
      expect(originals).toContainEqual(await pictures(variants[1]!.content))
      expect(await pictures(variants[0]!.content)).toHaveLength(50)
      for (const { line, parts, text: list } of variants) {
        expect(parts.map(({ seconds }) => seconds)).toEqual([1, 1, 1, 1, 1])
        expect(list).toContain('#EXT-X-TARGETDURATION:1\n')
        // Here, each part is as long as the longest one, so the peak is the largest part.
        const peak = Math.max(...parts.map(({ bytes }) => bytes)) * 8
        expect(Number(line['BANDWIDTH'])).toBe(peak)
        const sum = parts.reduce((total, { bytes }) => total + bytes, 0)
        expect(Number(line['AVERAGE-BANDWIDTH'])).toBe(Math.ceil((sum * 8) / 5))
        expect(line['FRAME-RATE']).toBe('10.000')
        expect(line['CLOSED-CAPTIONS']).toBe('NONE')
        expect(line['CODECS']).toMatch(/^"(?:avc1|av01)[\w.]+,mp4a\.40\.2"$/)
      }
    }
    // There is nothing that no page uses.
    expect(output.files.filter((name) => path.extname(name) && !used.has(name))).toEqual([])
    const report = messages.join('\n')
    const files = output.files.filter((name) => /^assets\/(?:.+\/|.*m3u8$)/.test(name) && path.extname(name))
    expect(report).toContain(`1 video with several qualities for HLS: ${files.length} more files with `)
    expect(report).toMatch(/ {4}a\.mp4 {2}H\.264, 854x480, 640x360, 15 files with /)
  })

  it('works with any base, names and place of the files', async () => {
    const { build, root } = await fixture(pageWith('<video controls src="./a.mp4"></video>'), STREAMING)
    const config: InlineConfig = {
      base: './',
      experimental: { renderBuiltUrl: (file) => `https://cdn.example.com/x/${file}` },
      build: {
        target: MODERN,
        rolldownOptions: {
          output: ['one', 'two'].map((dir) => ({
            dir: path.join(root, 'dist', dir),
            assetFileNames: `${dir}/files/[hash:10].[name][extname]`,
          })),
        },
      },
    }
    const { files, read, text } = await build(config)
    for (const dir of ['one', 'two']) {
      const [url] = /https:[^"]+m3u8/.exec(await text(`${dir}/index.html`))!
      const name = url.replace('https://cdn.example.com/x', dir)
      expect(name).toMatch(new RegExp(`^${dir}/${dir}/files/[\\w-]{10}\\.a\\.m3u8$`))
      const variants = await play(name, read)
      expect(await pictures(variants[1]!.content)).toHaveLength(50)
    }
    expect(files.filter((name) => name.endsWith('head.mp4'))).toHaveLength(4)
  })

  it('is complete when nothing is written to the disk', async () => {
    const { root } = await fixture(pageWith('<video controls src="./a.mp4"></video>'))
    const options: InlineConfig = {
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [squeezeVideo({ ...STREAMING, report: false })],
      build: { write: false, target: MODERN },
    }
    const { output } = (await viteBuild(options)) as Rolldown.RolldownOutput
    const files = new Map(
      output.map((file) => [file.fileName, Buffer.from(file.type === 'asset' ? file.source : file.code)]),
    )
    const [name] = playlists({ files: [...files.keys()] })
    const variants = await play(name!, async (file) => files.get(file)!)
    expect(await pictures(variants[1]!.content)).toHaveLength(50)
    expect(existsSync(path.join(root, 'dist'))).toBe(false)
  })

  it('needs no ffmpeg with a cache, and is the same with the plugin twice', async () => {
    const files = pageWith('<video controls src="./a.mp4"></video>')
    const one = await fixture(files, STREAMING)
    const first = await one.build()
    const two = await fixture(files, [STREAMING, { ...STREAMING, quality: 50 }])
    const { PATH } = process.env
    process.env['PATH'] = '/nowhere'
    const second = await two.build().finally(() => (process.env['PATH'] = PATH))
    expect(second.files).toEqual(first.files)
    for (const name of first.files.filter((file) => path.extname(file))) {
      expect([name, (await second.read(name)).equals(await first.read(name))]).toEqual([name, true])
    }
    expect(two.messages.join('\n')).toContain(' 0 files created, 4 from cache')
  })

  it('gets only what browsers of the target and the formats need', async () => {
    const { build, messages } = await fixture(pageWith('<video controls src="./a.mp4"></video>'), STREAMING)
    const modern = await build({ build: { target: MODERN } })
    // Only Safari takes a stream with AV1.
    expect(sourcesOf(await modern.text('index.html'))).toEqual([ALL[1], ALL[2]])
    const av1 = await fixture(pageWith('<video controls src="./a.mp4"></video>'), {
      ...STREAMING,
      formats: ['av1'],
    })
    expect(sourcesOf(await (await av1.build()).text('index.html'))).toEqual([ALL[0], ALL[2]])
    const none = await av1.build({ build: { target: MODERN } })
    expect(playlists(none)).toEqual([])
    expect(av1.messages.join('\n')).toContain('skipped a.mp4 as a stream: only Safari plays AV1 in a stream')
    expect(messages.join('\n')).not.toContain('skipped')
  })

  it('works in sources with conditions, without sound, and upright', async () => {
    const tall = await video({ width: 480, height: 854, rate: 10, seconds: 4, extra: NOISE })
    const body = `<video controls><source media="(orientation: portrait)" src="./tall.mp4"><source src="./a.mp4"></video>`
    const { build } = await fixture(pageWith(body, { 'tall.mp4': tall }), STREAMING)
    const output = await build({ build: { target: MODERN } })
    const text = await output.text('index.html')
    expect(sourcesOf(text)).toEqual([
      'tall.m3u8 HLS; codecs=avc1 media="(orientation: portrait)"',
      'tall.mp4 video/mp4; codecs=av01 media="(orientation: portrait)"',
      ALL[1],
      ALL[2],
    ])
    const variants = await play(
      playlists(output).find((name) => name.includes('tall'))!,
      output.read,
    )
    expect(variants.map(({ line }) => line['RESOLUTION'])).toEqual(['360x640', '480x854'])
    expect(variants[0]!.line['CODECS']).toMatch(/^"avc1\.\w+"$/)
  })

  it('is one file for scripts, and nothing else is written', async () => {
    const script = `import a from './a.mp4'\nconsole.log(a)`
    const { build } = await fixture({ ...pageWith(''), 'main.js': script }, STREAMING)
    const { files } = await build()
    expect(files.filter((name) => /m3u8|mp4/.test(name))).toEqual([
      expect.stringMatching(/^assets\/a-[^/]+\.mp4$/),
    ])
  })

  it('uses the quality that a build without streams found', async () => {
    const cacheDir = path.join(TMP, `streams-${randomUUID().slice(0, 8)}`)
    const files = pageWith('<video controls src="./a.mp4"></video>')
    const searches = async (options: VideoOptions): Promise<number> => {
      await (await fixture(files, { ...options, cacheDir, formats: ['h264'] })).build()
      const names = await readdir(cacheDir, { recursive: true })
      return names.filter((name) => name.endsWith('quality.json')).length
    }
    expect(await searches(FAST)).toBe(1)
    // Only the smaller size is new.
    expect(await searches(STREAMING)).toBe(2)
  })

  it('is one file in a library', async () => {
    const script = `export default () => <video controls src={a} />\nimport a from './a.mp4'`
    const { build } = await fixture({ 'lib.jsx': script, 'a.mp4': film }, STREAMING)
    const external = ['react/jsx-runtime']
    const { files, text } = await build({
      build: { lib: { entry: 'lib.jsx', formats: ['es'], fileName: 'lib' }, rolldownOptions: { external } },
    })
    expect(files).toEqual(['lib.mjs'])
    expect(await text('lib.mjs')).not.toContain('mpegurl')
  })

  it('can be chosen for some videos', async () => {
    const files = pageWith('<video src="./a.mp4"></video><video src="./films/b.mp4"></video>', {
      'films/b.mp4': Buffer.concat([film, Buffer.from([0, 0, 0, 8, ...Buffer.from('free')])]),
    })
    const { build } = await fixture(files, {
      ...FAST,
      small: false,
      videos: { 'films/*': { streaming: { minSeconds: 1 } } },
    })
    const output = await build({ build: { target: MODERN } })
    expect(playlists(output)).toEqual([expect.stringMatching(/^assets\/b-/)])
  })

  it('is written again in watch mode, also when only another file changed', async () => {
    const component = `export default () => <video controls src={a} />\nimport a from './a.mp4'`
    const { root } = await fixture({ ...pageWith(''), 'film.jsx': component })
    const main = path.join(root, 'main.js')
    const write = (text: string): Promise<void> =>
      writeFile(main, `import film from './film.jsx'\nconsole.log('${text}', film)`)
    await write('one')
    const dir = path.join(root, 'dist')
    const watcher = (await viteBuild({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [squeezeVideo({ ...STREAMING, report: false })],
      build: {
        watch: {},
        target: MODERN,
        outDir: dir,
        emptyOutDir: true,
        rolldownOptions: { external: ['react/jsx-runtime'] },
      },
    })) as Rolldown.RolldownWatcher
    const next = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const listen = (event: { code: string; error?: Error }): void => {
          if (event.code !== 'END' && event.code !== 'ERROR') return
          watcher.off('event', listen as never)
          if (event.code === 'END') resolve()
          else reject(event.error!)
        }
        watcher.on('event', listen as never)
      })
    const check = async (): Promise<void> => {
      const files = (await readdir(dir, { recursive: true })).map((name) => name.replaceAll('\\', '/'))
      const [name] = playlists({ files })
      const variants = await play(name!, (file) => readFile(path.join(dir, file)))
      expect(await pictures(variants[1]!.content)).toHaveLength(50)
    }
    try {
      await next()
      await check()
      // Otherwise the parts of the first build would still be there.
      await rm(path.join(dir, 'assets'), { recursive: true })
      const second = next()
      await write('two')
      await second
      await check()
    } finally {
      await watcher.close()
    }
  })
})

describe('no stream', SLOW, () => {
  /** Builds a page with and without the option. Both have to be the same. */
  async function expectSame(body: string, files: Files, reason: string): Promise<void> {
    const all = pageWith(body, files)
    const { build, messages } = await fixture(all, STREAMING)
    const [on, off] = [await build(), await (await fixture(all, FAST)).build()]
    expect(on.files).toEqual(off.files)
    expect(await on.text('index.html')).toBe(await off.text('index.html'))
    expect(messages.join('\n')).toContain(`skipped ${reason}`)
  }

  it('for short, small, transparent and HDR videos', async () => {
    const files = {
      'short.mp4': await video({ width: 854, height: 480, rate: 10, seconds: 2, extra: NOISE }),
      'small.mp4': await video({ picture: SOFT, seconds: 4 }),
      'clear.mov': await clearVideo({ width: 160, seconds: 3.5 }),
      'hdr.mp4': await hdrVideo('hlg', (x, y) => [x, y, (Math.sin(x * 900 * y) + 1) / 2]),
    }
    await expectSame(
      '<video src="./short.mp4"></video>',
      files,
      'short.mp4 as a stream: it is shorter than 3',
    )
    await expectSame(
      '<video src="./small.mp4"></video>',
      files,
      'small.mp4 as a stream: it is too small for several qualities',
    )
    const clear = 'clear.mov as a stream: it is transparent'
    await expectSame('<video src="./clear.mov"></video>', files, clear)
    await expectSame('<video src="./hdr.mp4"></video>', files, 'hdr.mp4 as a stream: it has HDR colors')
  })

  it('for a video that plays in a loop, or needs little data', async () => {
    const files = pageWith('<video autoplay muted loop src="./a.mp4"></video>', {
      'calm.mp4': await video({ picture: SOFT, width: 854, height: 480, rate: 10, seconds: 4 }),
    })
    const { build, messages } = await fixture(files, STREAMING)
    const output = await build()
    expect(playlists(output)).toEqual([])
    expect(sourcesOf(await output.text('index.html'))).toHaveLength(2)
    expect(messages.join('\n')).toContain('skipped a.mp4 as a stream: it plays in a loop')
    const calm = await fixture(
      { ...files, 'index.html': html('<video src="./calm.mp4"></video>') },
      STREAMING,
    )
    expect(playlists(await calm.build())).toEqual([])
    expect(calm.messages.join('\n')).toContain('skipped calm.mp4 as a stream: it needs so little data')
  })
})

describe('the parts of a video', () => {
  const create = async (args: string[], seconds: number): Promise<Buffer> => {
    const file = await saved(new Uint8Array())
    const cuts = ['-force_key_frames', `expr:${CUTS}`, '-movflags', '+faststart', '-map_metadata', '-1']
    ffmpeg(['-y', ...args, '-t', String(seconds), ...cuts, file])
    return readFile(file)
  }
  const PICTURE = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25']
  const join = (file: Buffer): Buffer => {
    const { head, parts } = cutMovie(file)
    const contents = parts.map((part) => part.content())
    expect(contents.map(({ length }) => length)).toEqual(parts.map(({ bytes }) => bytes))
    return Buffer.concat([head, ...contents])
  }
  /** The time and the loudness of each tenth of a second of the sound. */
  const loudness = async (content: Buffer): Promise<number[]> => {
    const sound = ffmpeg([
      '-i',
      await saved(content),
      '-map',
      '0:a',
      '-ac',
      '1',
      '-ar',
      '1000',
      '-f',
      's16le',
      '-',
    ])
    return Array.from({ length: Math.floor(sound.length / 200) }, (_, i) =>
      Math.max(...Array.from({ length: 100 }, (__, n) => Math.abs(sound.readInt16LE((i * 100 + n) * 2)))),
    )
  }

  it('are short at the start', async () => {
    const file = await create([...PICTURE, '-c:v', 'libx264', '-preset', 'ultrafast'], 14)
    const { parts } = cutMovie(file)
    expect(parts.map(({ start }) => start)).toEqual([0, 1, 2, 3, 4, 8, 12])
    expect(parts.map(({ seconds }) => Number(seconds.toFixed(4)))).toEqual([1, 1, 1, 1, 4, 4, 2])
  })

  it.each([
    ['25', 0],
    ['24000/1001', 0.4],
    ['1/2', 0],
  ])('have the same pictures at the same times with a rate of %s', async (rate, late) => {
    const input = ['-itsoffset', String(late), '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=${rate}`]
    const sound = ['-f', 'lavfi', '-i', TONE]
    const file = await create([...input, ...sound, '-c:v', 'libx264', '-preset', 'fast', '-c:a', 'aac'], 9)
    const joined = join(file)
    expect(await pictures(joined)).toEqual(await pictures(file))
    const timesOf = async (content: Buffer): Promise<number[]> => {
      const show = [
        '-map',
        '0:v',
        '-vf',
        'settb=1/1000',
        '-fps_mode',
        'passthrough',
        '-f',
        'framecrc',
        'pipe:1',
      ]
      const lines = ffmpeg(['-copyts', '-i', await saved(content), ...show])
        .toString()
        .split('\n')
      const times = lines.filter((line) => line.startsWith('0,')).map((line) => Number(line.split(',')[2]))
      // The first picture is there from the start, so only the others have to stay where they are.
      return times.slice(1).map((time) => time - times[1]!)
    }
    const [before, after] = [await timesOf(file), await timesOf(joined)]
    expect(after).toHaveLength(before.length)
    for (const [i, time] of after.entries()) expect(Math.abs(time - before[i]!)).toBeLessThanOrEqual(1)
    const { parts } = cutMovie(file)
    expect(parts[0]!.start).toBe(0)
    // The last picture can stay for longer than the sound.
    const length = parts.reduce((sum, { seconds }) => sum + seconds, 0)
    expect(length).toBeCloseTo(rate === '1/2' ? 10 : 9, 1)
  })

  it.each([1, 2])('are never without sound, with %i channels', async (channels) => {
    const sound = ['-itsoffset', '2', '-f', 'lavfi', '-i', `${TONE}:duration=2`]
    const encode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-ac', String(channels)]
    const file = await create([...PICTURE, ...sound, ...encode], 7)
    const loud = (await loudness(join(file))).map((value) => value > 500)
    // Silence fills the time before and after the sound. Safari would stop otherwise.
    expect(loud.length).toBeGreaterThanOrEqual(69)
    expect(loud.slice(0, 19)).not.toContain(true)
    expect(loud.slice(21, 39)).not.toContain(false)
    expect(loud.slice(42)).not.toContain(true)
  })

  it('do not exist when the sound goes on for longer', async () => {
    const long = ['-f', 'lavfi', '-i', `${TONE}:duration=6`]
    const short = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3']
    const file = await create([...short, ...long, '-c:v', 'libx264', '-c:a', 'aac'], 6)
    expect(() => cutMovie(file)).toThrow('its sound is longer than its pictures')
  })
})
