// Writes a page to see the difference between originals and new files:
// `node playground/compare.mjs intro.mp4 name=other.mov …`. The page is `playground/dist/compare.html`.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { findFfmpeg } from '@squeezekit/core/ffmpeg'
import { analyze } from '../src/analyze.ts'
import { encode } from '../src/encode.ts'
import { resolveOptions } from '../src/options.ts'
import { lookOf, planJob } from '../src/plan.ts'
import { chooseQuality } from '../src/search.ts'

/** Longer videos are cut, or the page gets too large. */
const SECONDS = 4
const root = import.meta.dirname
const dist = path.join(root, 'dist')
await mkdir(dist, { recursive: true })
const dir = await mkdtemp(path.join(dist, 'compare-'))
const ffmpeg = await findFfmpeg({ root })
if (!ffmpeg) throw new Error('ffmpeg is missing')
const options = resolveOptions({}, {})

const videos = []
for (const [i, argument] of process.argv.slice(2).entries()) {
  // `name=file` gives a video another name.
  const [, name = path.parse(argument).name, file] = /^(?:([^=]+)=)?(.+)$/.exec(argument)
  const original = path.join(dir, `${i}.mp4`)
  const input = ['-i', `file:${path.resolve(file)}`, '-t', String(SECONDS)]
  await ffmpeg.run([...input, '-map', '0:V:0', '-c', 'copy', '-movflags', '+faststart', original])
  const analysis = await analyze(ffmpeg, original)
  const look = lookOf(analysis, false)
  const versions = [{ title: 'Original', data: await readFile(original), about: '' }]
  for (const [format, title] of [
    ['av1', 'AV1'],
    ['h264', 'H.264'],
  ]) {
    const job = planJob(analysis, look, format, options, true)
    const { crf, score } = await chooseQuality(ffmpeg, original, job, analysis.seconds, options.quality)
    versions.push({
      title,
      data: await encode(ffmpeg, original, job, crf),
      about: `quality ${score?.toFixed(1)}`,
    })
  }
  videos.push({
    name,
    width: look.width,
    height: look.height,
    versions: versions.map(({ data, ...rest }) => ({
      ...rest,
      size: data.length,
      data: data.toString('base64'),
    })),
  })
}
await rm(dir, { recursive: true })

const page = await readFile(path.join(root, 'compare.html'), 'utf8')
const target = path.join(dist, 'compare.html')
await writeFile(
  target,
  page.replace('/* videos */', () => JSON.stringify(videos)),
)
console.log(target)
