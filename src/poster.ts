import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { encodeTexture } from '@squeezekit/core/textures'
import { withFilters } from './encode.ts'
import type { Look } from './plan.ts'

export type PosterFormat = 'avif' | 'webp'

/** The same as the defaults for textures in the 3D package. */
const SETTINGS: Record<PosterFormat, Record<string, number>> = {
  webp: { quality: 80, effort: 5 },
  avif: { quality: 60, effort: 4 },
}

/** The first picture of a video as an image. The video then starts without a jump. */
export async function createPoster(
  ffmpeg: Ffmpeg,
  file: string,
  look: Look,
  format: PosterFormat,
): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  const input = ['-loglevel', 'error', '-i', `file:${file}`, '-map', '0:V:0', '-frames:v', '1']
  const output = ['-c:v', 'png', '-f', 'image2pipe', 'pipe:1']
  await withFilters({ ...look, every: 1 }, (filters) =>
    ffmpeg.run([...input, '-vf', `${filters},format=rgb24`, ...output], (chunk) => chunks.push(chunk)),
  )
  const { width, height } = look
  const settings = SETTINGS[format]
  return encodeTexture({
    input: Buffer.concat(chunks),
    format,
    kind: 'color',
    size: { width, height },
    settings,
  })
}
