import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import react from '@vitejs/plugin-react'
import vue from '@vitejs/plugin-vue'
import type { InlineConfig, PluginOption } from 'vite'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import type { VideoOptions } from '../src/index.ts'
import { NOTHING, RED, gif, moving, painted } from './gifs.ts'
import { fixture, page, type Files, type Fixture, type Output } from './helpers.ts'
import { TONE, video } from './videos.ts'

const MODERN: InlineConfig = { build: { target: ['chrome125', 'firefox125', 'edge125'] } }

const GIF = moving([10, 10, 50])
const GLASS = gif({
  pictures: [0, 9].map((from) => ({ pixel: (x) => (x < from ? RED : NOTHING), transparent: NOTHING })),
})

let clip: Buffer
/** Noise, which needs enough data for several qualities. */
let film: Buffer
beforeAll(async () => {
  const noise = ['-vf', 'noise=alls=40:allf=t+u', '-c:v', 'libx264', '-crf', '12', '-preset', 'ultrafast']
  film = await video({ width: 854, height: 480, rate: 10, seconds: 3, extra: noise })
  clip = await video({ picture: 'gradients=speed=0.05:seed=3:n=6:type=spiral', sound: TONE, seconds: 0.5 })
})

interface Framework {
  plugin: () => PluginOption
  /** The component file, and a script that turns it into HTML. */
  files: (body: string, script?: string) => Files
}

const frameworks: Record<'react' | 'vue' | 'svelte', Framework> = {
  react: {
    plugin: () => react(),
    files: (body, script = '') => ({
      'App.jsx': `${script}\nexport default function App({ url = 'x.mp4', list = [] }) { return <main>${body}</main> }`,
      'server.js': `import { createElement } from 'react'\nimport { renderToStaticMarkup } from 'react-dom/server'\nimport App from './App.jsx'\nexport default () => renderToStaticMarkup(createElement(App))`,
      'main.js': `import App from './App.jsx'\nconsole.log(App)`,
    }),
  },
  vue: {
    plugin: () => vue(),
    files: (body, script = '') => ({
      'App.vue': `<script setup>\n${script}\nconst url = 'x.mp4'\n</script>\n<template><main>${body}</main></template>\n<style scoped>main { color: red }</style>`,
      'server.js': `import { createSSRApp } from 'vue'\nimport { renderToString } from 'vue/server-renderer'\nimport App from './App.vue'\nexport default () => renderToString(createSSRApp(App))`,
      'main.js': `import App from './App.vue'\nconsole.log(App)`,
    }),
  },
  svelte: {
    plugin: () => svelte({ configFile: false }),
    files: (body, script = '') => ({
      'App.svelte': `<script>\n${script}\nlet url = 'x.mp4'\n</script>\n<main>${body}</main>`,
      'server.js': `import { render } from 'svelte/server'\nimport App from './App.svelte'\nexport default () => render(App).body`,
      'main.js': `import App from './App.svelte'\nconsole.log(App)`,
    }),
  },
}

interface Rendered extends Fixture, Pick<Output, 'files' | 'read'> {
  /** What the server sends, without hashes and comments. */
  html: string
}

/** Builds for the browser and for the server, checks that both use the same files, and renders. */
async function render(
  name: keyof typeof frameworks,
  body: string,
  { script, config, options }: { script?: string; config?: InlineConfig; options?: VideoOptions } = {},
): Promise<Rendered> {
  const { plugin, files } = frameworks[name]
  const result = await fixture(
    {
      'index.html': page(),
      'package.json': '{"type":"module"}',
      'a.mp4': clip,
      'film.mp4': film,
      'a.gif': GIF,
      'glass.gif': GLASS,
      'painted.gif': painted,
      ...files(body, script),
    },
    { report: 'verbose', effort: 'fast', ...options },
    [plugin()],
  )
  const client = await result.build(config)
  const server = await result.build({
    ...config,
    build: { ...config?.build, ssr: 'server.js', outDir: 'server' },
  })
  const { default: run } = (await import(pathToFileURL(path.join(server.dir, 'server.js')).href)) as {
    default: () => string | Promise<string>
  }
  const html = await run()
  for (const [, file] of html.matchAll(/"\/(assets\/[^"]+)"/g)) expect(client.files).toContain(file)
  expect(server.files.filter((file) => /m3u8|mp4/.test(file))).toEqual([])
  return {
    ...result,
    files: client.files,
    read: client.read,
    html: html
      .replace(/<!--.*?-->/g, '')
      .replace(/ data-v-\w+(?:="")?/g, '')
      .replace(/-[\w-]{8}(?=\.\w+")/g, '-HASH')
      .replaceAll('/>', '>')
      .replaceAll('=""', '')
      .replace(/&quot;/g, "'")
      .replace(/av01[\w.]+/g, 'av01')
      .replace(/avc1[\w.]+/g, 'avc1'),
  }
}

const sources = (sound = ', mp4a.40.2'): string =>
  ['av01', 'avc1']
    .map((codec) => `<source src="/assets/a-HASH.mp4" type="video/mp4; codecs='${codec}${sound}'">`)
    .join('')
const extras = (poster = 'webp'): string => `poster="/assets/a-HASH.${poster}" width="320" height="180"`

describe.each(['react', 'vue', 'svelte'] as const)('%s', (name) => {
  const script = name === 'vue' ? '' : `import a from './a.mp4'`
  const src = name === 'vue' ? 'src="./a.mp4"' : 'src={a}'

  it('gets sources, a poster and the size', async () => {
    const { html } = await render(name, `<video controls ${src}></video>`, { script })
    expect(html).toBe(`<main><video ${extras()} controls>${sources()}</video></main>`)
    const short = await render(name, `<video controls ${src} />`, { script })
    expect(short.html).toBe(html)
  })

  it('gets a stream', { timeout: 120_000 }, async () => {
    const [load, url] =
      name === 'vue' ? ['', 'src="./film.mp4"'] : [`import film from './film.mp4'`, 'src={film}']
    const { html, files, read } = await render(name, `<video controls ${url}></video>`, {
      script: load,
      config: MODERN,
      options: { poster: false, streaming: { minSeconds: 1 } },
    })
    const stream = `<source src="/assets/film-HASH.m3u8" type="application/vnd.apple.mpegurl; codecs='avc1'">`
    const file = `<source src="/assets/film-HASH.mp4" type="video/mp4; codecs='av01'">`
    expect(html).toBe(`<main><video width="854" height="480" controls>${stream}${file}</video></main>`)
    // The browser build writes the parts, and the server build does not repeat them.
    const lists = files.filter((path) => path.endsWith('/list.m3u8'))
    expect(lists.map((path) => path.split('/').at(-2))).toEqual(['640x360', '854x480'])
    const [folder] = /^[\da-f]{16}/m.exec((await read(/film-[^/]+m3u8$/)).toString())!
    expect(lists[0]).toBe(`assets/${folder}/640x360/list.m3u8`)
  })

  it('gets one file when all browsers play it', async () => {
    const { html } = await render(name, `<video ${src}></video>`, { script, config: MODERN })
    expect(html).toBe(`<main><video ${extras('avif')} src="/assets/a-HASH.mp4"></video></main>`)
  })

  it('turns a GIF into videos, and keeps it in an <img>', async () => {
    const [load, url] = name === 'vue' ? ['', 'src="./a.gif"'] : [`import gif from './a.gif'`, 'src={gif}']
    const { html, messages } = await render(name, `<video loop ${url} /><img ${url} alt="" />`, {
      script: load,
      config: { build: { assetsInlineLimit: 0 } },
    })
    const start = '<main><video poster="/assets/a-HASH.webp" width="96" height="64" loop>'
    // React asks for the image early.
    expect(html.slice(html.indexOf('<main>'))).toBe(
      `${start}${sources('')}</video><img src="/assets/a-HASH.gif" alt></main>`,
    )
    expect(messages.join('\n')).not.toContain('cannot become a video')
  })

  it('gets two videos for a transparent GIF', async () => {
    const [load, url] =
      name === 'vue' ? ['', 'src="./glass.gif"'] : [`import gif from './glass.gif'`, 'src={gif}']
    const { html } = await render(name, `<video ${url}></video>`, {
      script: load,
      config: { build: { assetsInlineLimit: 0 } },
    })
    const safari = `<source src="/assets/glass-HASH.mp4" type="video/quicktime; codecs='hvc1'">`
    const others = `<source src="/assets/glass-HASH.webm" type="video/webm; codecs='vp9'">`
    expect(html).toBe(
      `<main><video poster="/assets/glass-HASH.webp" width="96" height="64">${safari}${others}</video></main>`,
    )
  })

  it('shows a GIF that cannot become a video as the poster', async () => {
    const [load, url] =
      name === 'vue' ? ['', 'src="./painted.gif"'] : [`import gif from './painted.gif'`, 'src={gif}']
    const { html, messages } = await render(name, `<video ${url}></video>`, {
      script: load,
      config: { build: { assetsInlineLimit: 0 } },
    })
    expect(html).toBe(
      '<main><video poster="/assets/painted-HASH.gif" src="/assets/painted-HASH.gif"></video></main>',
    )
    expect(messages.join('\n')).toMatch(/App\.\w+:\d+ painted\.gif cannot become a video: it is transparent/)
  })

  it('warns when code decides which GIF is shown', async () => {
    const choice = name === 'vue' ? ':src="url ? gif : other"' : 'src={url ? gif : other}'
    const load = `import gif from './a.gif'\nconst other = ''`
    const { messages } = await render(name, `<video ${choice}></video>`, { script: load })
    expect(messages.join('\n')).toMatch(
      /\.\/a\.gif cannot become a video: its URL is only known at runtime\. Write one element for each GIF\. No browser plays a GIF in <video>, so the element shows nothing\./,
    )
  })

  it('works with sources', async () => {
    const body = `<video controls><source ${src} type="video/mp4" /></video>`
    const { html } = await render(name, body, { script })
    expect(html).toBe(`<main><video ${extras()} controls>${sources()}</video></main>`)
  })

  it('removes the sound of videos in the background, unless a script can reach them', async () => {
    const options = { poster: false, dimensions: false }
    const flags = {
      react: ['autoPlay muted loop', 'autoPlay={true} muted={true}', 'autoPlay muted={off}'],
      vue: ['autoplay muted loop', ':autoplay="true" :muted="true"', 'autoplay :muted="off"'],
      svelte: ['autoplay muted loop', 'autoplay={true} muted={true}', 'autoplay bind:muted={off}'],
    }[name]
    const reach = { react: 'ref={null}', vue: 'ref="v"', svelte: 'onclick={() => (off = true)}' }[name]
    const body = [...flags, `${flags[0]} ${reach}`].map((text) => `<video ${text} ${src}></video>`)
    const off = name === 'svelte' ? 'let off = $state(false)' : 'const off = false'
    const { html } = await render(name, body.join(''), { script: `${script}\n${off}`, options })
    expect(html.split('</video>').map((part) => part.includes('mp4a'))).toEqual([
      false,
      false,
      true,
      true,
      false,
    ])
  })

  it('keeps a poster, and leaves URLs alone that are only known at runtime', async () => {
    const poster = name === 'vue' ? ':poster="url"' : 'poster={url}'
    const dynamic = name === 'vue' ? ':src="url"' : 'src={url}'
    const body = `<video ${poster} ${src}></video><video ${dynamic}></video>`
    const { html, messages } = await render(name, body, { script })
    expect(html).toBe(
      `<main><video width="320" height="180" poster="x.mp4">${sources()}</video><video src="x.mp4"></video></main>`,
    )
    expect(messages.join('\n')).toContain('its URL is only known at runtime')
  })
})

it('does not lose the attributes of a spread in React', async () => {
  const script = `import a from './a.mp4'\nconst props = { src: 'y.mp4', loop: true }`
  const after = await render('react', '<video src={a} {...props} />', { script })
  expect(after.html).toBe('<main><video src="y.mp4" loop></video></main>')
  expect(after.messages.join('\n')).toContain('other attributes can replace its URL')
  const moving = `import a from './a.gif'\nconst props = {}`
  const { messages } = await render('react', '<video src={a} {...props} />', { script: moving })
  expect(messages.join('\n')).toContain(
    'a.gif cannot become a video: other attributes can replace its URL. Write it after them.',
  )
  const before = await render('react', '<video {...props} src={a} />', { script })
  // The spread can have a poster and a size, and it has a `src`, so the element keeps its own.
  expect(before.html).toBe('<main><video src="/assets/a-HASH.mp4" loop></video></main>')
})

it('does nothing when code decides about the sources', async () => {
  const body = '<video>{[a].map((src) => <source key={src} src={src} />)}</video>'
  const { html, messages } = await render('react', body, { script: `import a from './a.mp4'` })
  // The import itself still gets a file that all browsers play.
  expect(html).toBe('<main><video><source src="/assets/a-HASH.mp4"></video></main>')
  expect(messages.join('\n')).not.toContain('Cannot')
})

it('works with Nuxt, which copies public/ itself and loads all files of a page early', async () => {
  const { files, plugin } = frameworks.vue
  // Nuxt gives Vite no path for `public/`, and reads the files of a page from the manifest.
  const nuxt = { name: 'nuxt:test' }
  const site = await fixture(
    { ...files('<video src="/a.mp4" controls></video>'), 'nuxt.config.ts': '', 'public/a.mp4': clip },
    {},
    [plugin(), nuxt],
  )
  const output = await site.build({
    publicDir: false,
    build: { manifest: true, copyPublicDir: false, rolldownOptions: { input: 'main.js' } },
  })
  expect(output.files.filter((file) => file.endsWith('.mp4'))).toHaveLength(2)
  const manifest = JSON.parse(await output.text('.vite/manifest.json')) as Record<string, { assets?: [] }>
  expect(manifest['main.js']!.assets ?? []).toEqual([])
})
