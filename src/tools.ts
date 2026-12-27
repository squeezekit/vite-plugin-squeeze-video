/**
 * What the `squeezekit` command needs from this package. It can change in every version, so do
 * not use it in a project.
 */
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { stat } from 'node:fs/promises'
import { analyze } from './analyze.ts'
import { FORMATS, partsOf, videoArguments, withTemporary } from './encode.ts'
import { WORTH_IT } from './context.ts'
import { lookOf, planJob, reasonToKeep } from './plan.ts'
import { samples } from './search.ts'

export interface TriedVideo {
  /** About how large the new file is. */
  bytes: number
  seconds: number
  /** Why the video has to stay as it is. */
  reason?: string
}

/**
 * Finds out about how large a video is as AV1. It only encodes a few seconds with the usual
 * quality, because a whole video takes minutes.
 */
export async function tryVideo(ffmpeg: Ffmpeg, file: string, unheard: boolean): Promise<TriedVideo> {
  const [analysis, { size }] = await Promise.all([analyze(ffmpeg, file), stat(file)])
  const { seconds, sound: heard } = analysis
  const reason = reasonToKeep(analysis)
  if (reason) return { bytes: size, seconds, reason }
  const settings = { effort: 'fast', sound: 'auto' } as const
  const job = planJob(analysis, lookOf(analysis, false), 'av1', settings, unheard)
  const parts = samples(seconds)
  const pictures = await withTemporary(async (target) => {
    const { inputs, graph } = partsOf(file, parts, job.look)
    const from = ['-loglevel', 'error', ...inputs, '-filter_complex', `${graph}[v]`, '-map', '[v]', '-an']
    const plain = ['-fps_mode', 'passthrough', ...videoArguments(job, FORMATS.av1.usual)]
    await ffmpeg.run([...from, ...plain, `file:${target}`])
    return (await stat(target)).size
  })
  const measured = Math.min(
    seconds,
    parts.reduce((sum, { length }) => sum + length, 0),
  )
  const kilobits =
    job.sound === false ? 0 : job.sound === 'copy' ? (heard?.bitrate ?? 128) : job.sound.bitrate
  const bytes = Math.round((pictures / measured) * seconds + (kilobits * 1000 * seconds) / 8)
  return { bytes: bytes < size * WORTH_IT ? bytes : size, seconds }
}
