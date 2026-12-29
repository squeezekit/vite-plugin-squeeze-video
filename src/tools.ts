/**
 * What the `squeezekit` command needs from this package. It can change in every version, so do
 * not use it in a project.
 */
import type { Ffmpeg } from '@squeezekit/core/ffmpeg'
import { stat } from 'node:fs/promises'
import { isVisible, withAlpha } from './alpha.ts'
import { analyze } from './analyze.ts'
import {
  FORMATS,
  encodeClear,
  paceOf,
  partsOf,
  videoArguments,
  withFilters,
  withFolder,
  withTemporary,
  isTooSmallForAv1,
} from './encode.ts'
import { WORTH_IT } from './context.ts'
import { cannotPaint, lookOf, planJob, reasonToKeep } from './plan.ts'
import { samples } from './search.ts'

export interface TriedVideo {
  /** About how large the new file is. */
  bytes: number
  seconds: number
  /** What it would become. Transparent videos also need HEVC for Safari. */
  format: 'AV1' | 'H.264' | 'VP9'
  /** Why the video has to stay as it is. */
  reason?: string
}

/**
 * Finds out about how large a video is as AV1, or as VP9 when it is transparent. It only encodes a few
 * seconds with the usual quality, because a whole video takes minutes.
 */
export async function tryVideo(ffmpeg: Ffmpeg, file: string, unheard: boolean): Promise<TriedVideo> {
  const [first, { size }] = await Promise.all([analyze(ffmpeg, file), stat(file)])
  const analysis = await withAlpha(file, first, (alpha) => isVisible(ffmpeg, file, alpha))
  const { seconds, sound: heard } = analysis
  const look = lookOf(analysis, false)
  const isClear = look.alpha !== undefined
  const format = isClear ? 'vp9' : isTooSmallForAv1(look) ? 'h264' : 'av1'
  const name = ({ vp9: 'VP9', h264: 'H.264', av1: 'AV1' } as const)[format]
  const missing = [FORMATS.hevc, FORMATS.vp9].find(({ encoder }) => !ffmpeg.encoders.has(encoder))
  const reason =
    reasonToKeep(analysis, true) ??
    cannotPaint(look, ffmpeg) ??
    (isClear && missing ? `it is transparent, and ffmpeg has no ${missing.encoder}` : undefined) ??
    (format === 'h264' && !ffmpeg.encoders.has(FORMATS.h264.encoder)
      ? `ffmpeg has no ${FORMATS.h264.encoder}`
      : undefined)
  if (reason) return { bytes: size, seconds, format: name, reason }
  const settings = { effort: 'fast', sound: 'auto' } as const
  const job = planJob(analysis, look, format, settings, unheard)
  const { gif } = analysis
  const parts = samples(seconds, gif)
  const encodeParts = async (target: string, filters: string): Promise<number> => {
    const { inputs, graph } = partsOf(file, parts, filters, job)
    const from = [
      '-loglevel',
      'error',
      ...inputs,
      '-filter_complex',
      `${graph}${paceOf(job)}[v]`,
      '-map',
      '[v]',
      '-an',
    ]
    const plain = ['-fps_mode', 'passthrough', ...videoArguments(job, FORMATS[format].usual)]
    await ffmpeg.run([...from, ...plain, `file:${target}`])
    return (await stat(target)).size
  }
  const encodeClearParts = async (folder: string, filters: string): Promise<number> => {
    const { inputs, graph } = partsOf(file, parts, filters, job)
    const request = { inputs, graph: graph + paceOf(job) }
    const [target] = await encodeClear(ffmpeg, job, FORMATS.vp9.usual, request, folder)
    return (await stat(target!)).size
  }
  const pictures = await withFilters(look, (filters) =>
    isClear
      ? withFolder((folder) => encodeClearParts(folder, filters))
      : withTemporary((target) => encodeParts(target, filters)),
  )
  const all = gif ? gif.count : seconds
  const measured = Math.min(
    all,
    parts.reduce((sum, { length }) => sum + length, 0),
  )
  const kilobits =
    job.sound === false ? 0 : job.sound === 'copy' ? (heard?.bitrate ?? 128) : job.sound.bitrate
  const bytes = Math.round((pictures / measured) * all + (kilobits * 1000 * seconds) / 8)
  // No browser plays a GIF in a `<video>`, so the plugin never keeps one because of its size.
  return { bytes: gif || bytes < size * WORTH_IT ? bytes : size, seconds, format: name }
}
