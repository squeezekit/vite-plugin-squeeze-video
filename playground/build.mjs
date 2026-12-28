// Builds a page with videos, and serves it as different browsers see it: `node playground/build.mjs`
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { build } from 'vite'
import squeezeVideo from '../dist/index.js'
import { TONE, clearVideo, video } from '../test/videos.ts'

const PORT = 4809
const root = import.meta.dirname
const file = (...parts) => path.join(root, ...parts)

await Promise.all(['videos', 'public/originals'].map((dir) => mkdir(file(dir), { recursive: true })))
const soft = 'gradients=speed=0.05:n=6:type=spiral:seed='
const videos = await Promise.all([
  video({ width: 1920, height: 1080, seconds: 3, picture: `${soft}3`, sound: TONE }),
  video({ width: 960, height: 540, seconds: 3, picture: `${soft}5`, sound: TONE }),
  // Phones record as fast as screens can never show it.
  video({ width: 540, height: 960, seconds: 3, rate: 120, picture: `${soft}7`, extension: 'mov' }),
])
for (const [i, name] of ['hero.mp4', 'clip.mp4', 'phone.mov'].entries()) {
  await writeFile(file('videos', name), videos[i])
  await writeFile(file('public/originals', name.replace('.mov', '.mp4')), videos[i])
}
// An orange circle that moves to the right.
await writeFile(file('videos', 'glass.mov'), await clearVideo({ seconds: 3, sound: TONE }))

await build({
  root,
  base: './',
  configFile: false,
  logLevel: 'warn',
  build: { outDir: 'dist/page', emptyOutDir: true },
  plugins: [squeezeVideo({ cacheDir: 'dist/cache', report: 'verbose', public: false })],
})

const TYPES = {
  html: 'text/html',
  js: 'text/javascript',
  mp4: 'video/mp4',
  webm: 'video/webm',
  webp: 'image/webp',
}
const MODES = {
  normal: 'as it is',
  'no-av1': 'a device that cannot play AV1',
  old: 'a browser that ignores "media"',
  broken: 'the AV1 files are missing',
  phone: 'a small screen',
}

/** Changes a file so that the browser behaves like another one. */
function asSeenBy(mode, name, content) {
  if (name.endsWith('.html')) {
    if (mode === 'no-av1') return Buffer.from(content.toString().replaceAll('av01', 'none'))
    if (mode === 'old') return Buffer.from(content.toString().replaceAll(/ media="[^"]*"/g, ''))
  }
  // The index of new files is at the start. Anywhere else, these letters can also be a part of a picture.
  const isAv1 = name.endsWith('.mp4') && content.subarray(0, 4096).includes('av1C')
  return mode === 'broken' && isAv1 ? undefined : content
}

const server = createServer(async (request, response) => {
  const [, mode, ...rest] = new URL(request.url, 'http://localhost').pathname.split('/')
  const name = rest.join('/') || 'index.html'
  if (mode === 'phone' && name === 'index.html') {
    const load = `window.report = this.contentWindow.report`
    const style = 'width: 390px; height: 700px'
    response.writeHead(200, { 'content-type': 'text/html' })
    return response.end(
      `<!doctype html><iframe src="../normal/index.html" style="${style}" onload="${load}"></iframe>`,
    )
  }
  const target = path.join(root, 'dist/page', path.posix.join('/', name))
  const found = MODES[mode] && (await readFile(target).catch(() => undefined))
  const content = found && asSeenBy(mode, name, found)
  if (!content) return response.writeHead(404).end()
  // Browsers only jump in videos when a server can send parts of them.
  const headers = { 'content-type': TYPES[name.split('.').pop()] ?? 'text/plain', 'accept-ranges': 'bytes' }
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '')
  if (!range) return response.writeHead(200, headers).end(content)
  const from = Number(range[1])
  const to = Math.min(Number(range[2] || Infinity), content.length - 1)
  headers['content-range'] = `bytes ${from}-${to}/${content.length}`
  response.writeHead(206, headers).end(content.subarray(from, to + 1))
})
server.listen(PORT, '127.0.0.1', () => {
  for (const [mode, title] of Object.entries(MODES))
    console.log(`http://127.0.0.1:${PORT}/${mode}/  ${title}`)
})
