import squeeze3D from '@squeezekit/vite-plugin-squeeze-3d'
import squeezeAudio from '@squeezekit/vite-plugin-squeeze-audio'
import squeezeFonts from '@squeezekit/vite-plugin-squeeze-fonts'
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'
import { expect, it } from 'vite-plus/test'
import { ffmpeg, fixture } from './helpers.ts'
import { TONE, video } from './videos.ts'

const SOFT = 'gradients=speed=0.05:seed=3:n=6:type=spiral'

it('works together with the other SqueezeKit plugins', async () => {
  const poster = ffmpeg(['-f', 'lavfi', '-i', `${SOFT}:size=320x180`, '-frames:v', '1', '-f', 'apng', '-'])
  const { build, messages } = await fixture(
    {
      'index.html': `<!doctype html><html lang="en"><head><title>Test</title><script type="module" src="/main.js"></script></head><body><video id="a" src="./a.mp4"></video><video id="b" poster="./b.png" src="./b.mp4"></video><audio src="./c.wav"></audio></body></html>`,
      'main.js': `import a from './a.mp4'\nconsole.log(a)`,
      'a.mp4': await video({ picture: SOFT, sound: TONE }),
      'b.mp4': await video({ picture: SOFT.replace('seed=3', 'seed=8'), sound: TONE }),
      'b.png': poster,
      'c.wav': ffmpeg(['-f', 'lavfi', '-i', TONE, '-t', '1', '-f', 'wav', '-']),
    },
    { effort: 'fast' },
    [squeezeImages(), squeezeFonts(), squeeze3D(), squeezeAudio()],
  )
  const { files, text } = await build()
  const names = files.map((name) => name.replace(/-[\w-]{8}\./, '.')).toSorted()
  expect(names.filter((name) => name.endsWith('.mp4'))).toEqual([
    'assets/a.mp4',
    'assets/a.mp4',
    'assets/b.mp4',
    'assets/b.mp4',
  ])
  expect(names.filter((name) => /\.(?:wav|m4a|weba?|webm)$/.test(name))).toEqual([
    'assets/c.m4a',
    'assets/c.webm',
  ])
  const html = await text('index.html')
  // The poster of the first video is new, and the one of the second stays the user's.
  expect(html).toMatch(/<video poster="\/assets\/a-[^"]+\.webp" width="320" height="180" id="a">/)
  expect(html).toMatch(/<video width="320" height="180" id="b" poster="\/assets\/b-[^"]+\.(?:png|webp)">/)
  expect(html.match(/<source /g)).toHaveLength(6)
  const output = messages.join('\n')
  expect(output).toMatch(/squeeze-video\] 2 videos,/)
  expect(output).toMatch(/squeeze-audio\] 1 sound,/)
})
