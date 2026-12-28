/**
 * Turns HDR colors into normal ones. Many builds of ffmpeg have no good filter for this, and different
 * filters give different pictures. So this creates a table with colors, which the filter `lut3d` applies.
 */

/** Raise this when the table changes. It is a part of the names of files in the cache. */
export const HDR_VERSION = 1

/** HLG is what iPhones record. Films, games and other phones mostly use PQ. */
export type Signal = 'hlg' | 'pq'

/** What has to be known about a video to change its colors. */
export interface Hdr {
  signal: Signal
  range: 'tv' | 'pc'
  version: number
}

/** The signal among the names that ffmpeg prints, or nothing when a video is not HDR. */
export const signalOf = (names: string[]): Signal | undefined =>
  names.includes('arib-std-b67') ? 'hlg' : names.includes('smpte2084') ? 'pq' : undefined

type Color = [red: number, green: number, blue: number]

/** How bright white paper is, in nits. Everything above it is light, such as the sun or a lamp. */
const WHITE = 203
/** The brightest light of HLG. A few videos with PQ have more, which becomes white. */
const PEAK = 1000
/** How many steps the table has for each color. */
const STEPS = 65
/** How a screen with normal colors turns numbers into light, from ITU-R BT.1886. */
const GAMMA = 2.4
/** Colors that are further outside than this do not exist on screens and in cameras. */
const FAR_OUTSIDE = 1.25

/** From ITU-R BT.2100, table 4. */
const [M1, M2] = [2610 / 16384, (2523 / 4096) * 128]
const [C1, C2, C3] = [3424 / 4096, (2413 / 4096) * 32, (2392 / 4096) * 32]
/** From ITU-R BT.2100, table 5. */
const A = 0.17883277
const B = 1 - 4 * A
const C = 0.5 - A * Math.log(4 * A)

/** A signal of PQ from 0 to 1 as light in nits, and the other way. */
const pqToNits = (signal: number): number => {
  const power = signal ** (1 / M2)
  return 10_000 * (Math.max(0, power - C1) / (C2 - C3 * power)) ** (1 / M1)
}
const nitsToPq = (nits: number): number => {
  const power = (nits / 10_000) ** M1
  return ((C1 + C2 * power) / (1 + C3 * power)) ** M2
}

/** How much of the light in a scene a signal of HLG stands for, from 0 to 1. */
const hlgToScene = (signal: number): number =>
  signal <= 0.5 ? signal ** 2 / 3 : (Math.exp((signal - C) / A) + B) / 12

/** The light in nits that a screen shows for a signal. */
function toNits([red, green, blue]: Color, signal: Signal): Color {
  if (signal === 'pq') return [pqToNits(red), pqToNits(green), pqToNits(blue)]
  const scene: Color = [hlgToScene(red), hlgToScene(green), hlgToScene(blue)]
  const brightness = 0.2627 * scene[0] + 0.678 * scene[1] + 0.0593 * scene[2]
  // A screen has more contrast than the scene.
  const factor = PEAK * brightness ** 0.2
  return scene.map((value) => value * factor) as Color
}

/** From the colors of BT.2020 to those of BT.709. Colors that do not exist there get negative parts. */
const toSmall = ([red, green, blue]: Color): Color => [
  1.660491 * red - 0.587641 * green - 0.07285 * blue,
  -0.12455 * red + 1.132899 * green - 0.008349 * blue,
  -0.018151 * red - 0.100579 * green + 1.11873 * blue,
]

/**
 * Mixes colors with white that normal screens do not have, until they fit. This keeps the kind of
 * color, and cutting off would not. Colors just inside make some room for them, so that different colors
 * stay different.
 */
function fit(large: Color): Color {
  const small = toSmall(large)
  const most = Math.max(...small)
  // From 0 for gray to 1 for the strongest colors of BT.709, and more for others.
  const strength = 1 - Math.min(...small) / most
  if (!(strength > 0)) return small
  const room = Math.min(...large.map((value) => (value < most ? most / (most - value) : Infinity)))
  // How strong this kind of color can get in BT.2020.
  const strongest = Math.min(FAR_OUTSIDE, Math.max(1, strength * room))
  const start = 1 - (strongest - 1) / 2
  if (strength <= start) return small
  const share = Math.min(1, (strength - start) / (strongest - start))
  const factor = (1 - (1 - start) * (1 - share) ** 3) / strength
  return small.map((value) => most - (most - value) * factor) as Color
}

/** Leaves dark and normal light as it is, and makes bright light softly darker. From ITU-R BT.2390. */
export function rollOff(nits: number): number {
  const peak = nitsToPq(PEAK)
  const most = nitsToPq(WHITE) / peak
  const knee = 1.5 * most - 0.5
  const light = Math.min(1, nitsToPq(nits) / peak)
  if (light <= knee) return nits
  const t = (light - knee) / (1 - knee)
  const curve =
    (2 * t ** 3 - 3 * t ** 2 + 1) * knee +
    (t ** 3 - 2 * t ** 2 + t) * (1 - knee) +
    (3 * t ** 2 - 2 * t ** 3) * most
  return pqToNits(curve * peak)
}

/** What a normal video says for the same color. All numbers are from 0 to 1. */
export function toNormal(color: Color, signal: Signal): Color {
  const large = toNits(color, signal)
  const fitting = fit(large)
  const most = Math.max(...fitting)
  if (!(most > 0)) return [0, 0, 0]
  // All parts get darker together, because each one alone would change the color.
  const light = rollOff(most)
  const white = Math.max(0, Math.min(...fitting) / most)
  // Very bright light also gets whiter. Without this, all parts of a sunset would have the same color.
  const factor = white < 1 ? (1 - white ** ((light / most) ** 0.25)) / (1 - white) : 1
  return fitting.map((value) => {
    const share = 1 - (1 - value / most) * factor
    return Math.min(1, Math.max(0, (share * light) / WHITE)) ** (1 / GAMMA)
  }) as Color
}

const tables = new Map<Signal, string>()

/** The table as a file with the ending `.cube`. */
export function tableFor(signal: Signal): string {
  let table = tables.get(signal)
  if (table === undefined) {
    const steps = Array.from({ length: STEPS }, (_, i) => i / (STEPS - 1))
    const colors = steps.flatMap((blue) =>
      steps.flatMap((green) => steps.map((red) => toNormal([red, green, blue], signal))),
    )
    const lines = colors.map((color) => color.map((value) => value.toFixed(6)).join(' '))
    tables.set(signal, (table = `LUT_3D_SIZE ${STEPS}\n${lines.join('\n')}\n`))
  }
  return table
}
