import { describe, expect, it } from 'vite-plus/test'
import { cleanMp4, typeOf } from '../src/mp4.ts'
import { ffmpeg } from './helpers.ts'
import { TONE, about, frames, saved, video } from './videos.ts'

const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac']
/** The names of the outer boxes. */
function boxes(file: Buffer): string[] {
  const names: string[] = []
  for (let at = 0; at < file.length; at += file.readUInt32BE(at))
    names.push(file.toString('latin1', at + 4, at + 8))
  return names
}

describe('cleanMp4', () => {
  it('moves the index to the front, and changes nothing else', async () => {
    const original = await video({ sound: TONE, extra: H264 })
    expect(boxes(original)).toEqual(['ftyp', 'free', 'mdat', 'moov'])
    const clean = cleanMp4(original)!
    expect(boxes(clean)).toEqual(['ftyp', 'moov', 'mdat'])
    expect(await frames(clean)).toEqual(await frames(original))
    expect(clean.length).toBeLessThan(original.length)
    // A second time, there is nothing to do.
    expect(cleanMp4(clean)).toBeUndefined()
  })

  it('works for QuickTime files', async () => {
    const original = await video({ sound: TONE, extension: 'mov', extra: H264 })
    const clean = cleanMp4(original)!
    expect(boxes(clean).indexOf('moov')).toBeLessThan(boxes(clean).indexOf('mdat'))
    expect(await frames(clean, 'mov')).toEqual(await frames(original, 'mov'))
  })

  it('removes the place of the recording, and leaves other small notes', async () => {
    const place = [...H264, '-movflags', '+faststart', '-metadata', 'location=+41.0082+028.9784/']
    for (const [extension, note] of [
      ['mp4', 'loci'],
      ['mov', '+41.0082'],
    ] as const) {
      const original = await video({ extra: place, extension })
      expect(original.toString('latin1')).toContain(note)
      const clean = cleanMp4(original)!
      expect(clean.toString('latin1')).not.toContain(note)
      expect(await frames(clean, extension)).toEqual(await frames(original, extension))
    }
    const title = [...H264, '-movflags', '+faststart', '-metadata', 'title=Hello']
    expect(cleanMp4(await video({ extra: title }))).toBeUndefined()
  })

  it('understands indexes with 64 bits', async () => {
    const original = await video({ extra: H264 })
    const index = original.indexOf('stco') - 4
    const count = original.readUInt32BE(index + 12)
    // Writes the list with larger numbers, and makes all boxes around it longer.
    const wide = Buffer.alloc(16 + count * 8)
    wide.writeUInt32BE(wide.length)
    wide.write('co64', 4, 'latin1')
    wide.writeUInt32BE(count, 12)
    for (let i = 0; i < count; i++) {
      wide.writeBigUInt64BE(BigInt(original.readUInt32BE(index + 16 + i * 4)), 16 + i * 8)
    }
    for (const name of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
      const at = original.indexOf(name) - 4
      original.writeUInt32BE(original.readUInt32BE(at) + count * 4, at)
    }
    const size = original.readUInt32BE(index)
    const changed = Buffer.concat([original.subarray(0, index), wide, original.subarray(index + size)])
    expect(await frames(cleanMp4(changed)!)).toEqual(await frames(changed))
  })

  it('removes the wrong list of ffmpeg from AV1 files, which stops Safari after a jump', async () => {
    const extra = ['-c:v', 'libsvtav1', '-preset', '10', '-movflags', '+faststart']
    const original = await video({ extra })
    expect(original.includes('sdtp')).toBe(true)
    const clean = cleanMp4(original)!
    expect(clean.includes('sdtp')).toBe(false)
    expect(clean.length).toBe(original.length)
    expect(await frames(clean)).toEqual(await frames(original))
    // In H.264 files it is right, and stays.
    const other = await video({ extra: [...H264, '-bf', '2'] })
    expect(cleanMp4(other)!.includes('sdtp')).toBe(other.includes('sdtp'))
  })

  it('leaves files that it does not understand', async () => {
    const parts = [...H264, '-movflags', '+frag_keyframe+empty_moov']
    expect(cleanMp4(await video({ extra: parts }))).toBeUndefined()
    expect(cleanMp4(Buffer.from('this is not a video at all'))).toBeUndefined()
    expect(cleanMp4(Buffer.alloc(0))).toBeUndefined()
    const broken = (await video({ extra: H264 })).subarray(0, -20)
    expect(cleanMp4(broken)).toBeUndefined()
  })
})

describe('typeOf', () => {
  it('says what is in a file', async () => {
    const file = await saved(await video({ sound: TONE, extra: H264 }))
    const encoded = async (...settings: string[]): Promise<string> => {
      const target = file.replace('.mp4', `-${settings.length}.mp4`)
      ffmpeg(['-y', '-i', file, ...settings, target])
      const { readFile } = await import('node:fs/promises')
      return typeOf(await readFile(target))
    }
    expect(await encoded('-c:v', 'libsvtav1', '-preset', '10', '-pix_fmt', 'yuv420p10le')).toBe(
      'video/mp4; codecs="av01.0.00M.10, mp4a.40.2"',
    )
    expect(await encoded('-c:v', 'libsvtav1', '-preset', '10', '-an')).toBe(
      'video/mp4; codecs="av01.0.00M.08"',
    )
    expect(await encoded('-c:v', 'libx264', '-profile:v', 'high', '-level', '4.0', '-an')).toBe(
      'video/mp4; codecs="avc1.640028"',
    )
    expect(typeOf(Buffer.from('nothing'))).toBe('video/mp4')
    expect((await about(await video())).codec).toBe('h264')
  })
})
