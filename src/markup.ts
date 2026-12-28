import path from 'node:path'
import type MagicString from 'magic-string'
import { find, type Attribute, type ChangeElement, type Dialect, type Tag } from '@squeezekit/core/markup'
import { GIF_FILE } from './analyze.ts'
import type { Context, Version } from './context.ts'

/** Containers that usually have the best quality. People often add a WebM file for its size. */
const GOOD_SOURCE = /\.(?:mov|mp4|m4v|mkv|avi)(?:[?#]|$)/i
const GIF_URL = /\.gif(?:[?#]|$)/i
const IS_AV1 = /\bav0?1\b/i
/** With one of these, a script or a person can turn on the sound: `id`, `ref`, `onClick` or `bind:muted`. */
const REACHABLE = /^(?:id|ref|controls|on.+|v-on|v-model|(?:Bind|On|Use)Directive|AttachTag)$/

const GIF_IMPORT = /\bimport\s+([\w$]+)\s+from\s*(["'])([^"']+\.gif)(?:\?url)?\2/gi
const REPLACED = 'other attributes can replace its URL'

/** Removes an attribute, with the space in front of it. */
function removeAttribute(output: MagicString, tag: Tag, { start, end }: Attribute): void {
  let from = start
  while (from > tag.nameEnd && /\s/.test(output.original[from - 1]!)) from--
  output.remove(from, end)
}

/** Writes `<source>` elements. `original` is the text of the attribute with the URL of the original. */
function sourcesFor(versions: Version[], original: string, dialect: Dialect, condition?: string): string {
  return versions
    .map(({ file, type, media }) =>
      [
        '<source',
        file ? dialect.file('src', file) : original,
        type && dialect.attribute('type', type),
        condition ?? (media && dialect.attribute('media', media)),
        '/>',
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join('')
}

/** `autoplay` in HTML, and `autoPlay`, `autoPlay={true}` or `:autoplay="true"` in components. */
function isOn(tag: Tag, name: string, code: string): boolean {
  const attribute = find(tag, name)
  if (!attribute) return false
  if (attribute.value !== undefined) return attribute.value !== 'false'
  return /=\s*["{]\s*true\s*["}]$/.test(code.slice(attribute.start, attribute.end))
}

/** Whether nobody can ever hear a video, such as one in the background of a page. */
const isUnheard = (tag: Tag, code: string): boolean =>
  isOn(tag, 'autoplay', code) &&
  isOn(tag, 'muted', code) &&
  tag.spread === undefined &&
  !tag.attributes.some(({ name }) => REACHABLE.test(name))

/** Returns `width` and `height` attributes, unless they could change the layout. */
function dimensions(
  tag: Tag,
  code: string,
  natural: { width: number; height: number },
  dialect: Dialect,
): string[] {
  const style = find(tag, 'style')
  if (style && /width|height/i.test(code.slice(style.start, style.end))) return []
  const [width, height] = [find(tag, 'width'), find(tag, 'height')]
  const ratio = natural.width / natural.height
  const write = (name: string, value: number): string => dialect.attribute(name, String(Math.round(value)))
  if (!width && !height) return [write('width', natural.width), write('height', natural.height)]
  const known = Number((width ?? height)!.value)
  if ((width && height) || !(known > 0)) return []
  return [width ? write('height', known / ratio) : write('width', known * ratio)]
}

/** Finds the file of an element and makes it smaller. `watch` hears about each file that is used. */
export function videoChanger(
  { config, options, report, versions, squeeze, details, inlines, whyGif, isTransparent }: Context,
  id: string,
  code: string,
  watch: (file: string) => void,
): ChangeElement {
  const lineOf = (offset: number): number => code.slice(0, offset).split('\n').length

  return async ({ tag, children, dynamic }, dialect, output) => {
    const skip = (url: string, reason: string): void =>
      report.skipped(`${report.relative(id)}:${lineOf(tag.start)}`, url, reason)
    /** The file behind the `src` of an element, when the plugin may change it. */
    const fileOf = async (element: Tag): Promise<string | undefined> => {
      const src = find(element, 'src')
      if (!src) return undefined
      if (element.spread !== undefined && element.spread > src.start) {
        skip(src.value ?? '', REPLACED)
        const found = src.value === undefined ? undefined : await dialect.resolve(src.value)
        const file = src.file ?? (found && 'file' in found ? found.file : '')
        if (GIF_FILE.test(file))
          warnAboutGif(report.relative(file), `${REPLACED}. Write it after them`, 'nothing')
        return undefined
      }
      if (src.file) return src.file
      if (src.value === undefined) {
        const reason = 'its URL is only known at runtime'
        skip('', reason)
        warnAboutCode(src.start, src.end, reason)
        return undefined
      }
      const resolved = await dialect.resolve(src.value)
      if ('file' in resolved) return resolved.file
      skip(src.value, resolved.skip)
      return undefined
    }
    const textOf = ({ start, end }: Attribute): string => code.slice(start, end)
    /** Adds a poster and the size. Other attributes can contain them already. */
    const complete = async (file: string, canHavePoster = true): Promise<void> => {
      const { dimensions: wantsSize } = options
      const wantsPoster = options.poster && canHavePoster
      if (tag.spread !== undefined || !(wantsPoster || wantsSize)) return
      const needsPoster = wantsPoster && !find(tag, 'poster') && dialect.accepts(tag.name, 'poster')
      const found = await details(file, needsPoster)
      if (!found) return
      const added = [
        ...(found.poster ? [dialect.file('poster', found.poster)] : []),
        ...(wantsSize ? dimensions(tag, code, found, dialect) : []),
      ]
      if (added.length > 0) output.appendLeft(tag.nameEnd, ` ${added.join(' ')}`)
      watch(file)
    }
    /** The element would be empty, and nobody would know why. */
    const warnAboutGif = (name: string, reason: string, shown: string): void =>
      report.warn(
        `${report.relative(id)}:${lineOf(tag.start)} ${name} cannot become a video: ${reason}. ` +
          `No browser plays a GIF in <video>, so the element shows ${shown}.`,
      )
    /** Finds imported GIFs in code that decides what plays, such as `isDark ? night : day`. */
    const warnAboutCode = (from: number, to: number, reason: string): void => {
      const text = code.slice(from, to)
      for (const [, name, , url] of code.matchAll(GIF_IMPORT)) {
        const isUsed = new RegExp(`(?<![\\w$])${name!.replaceAll('$', '\\$')}(?![\\w$])`).test(text)
        if (isUsed) warnAboutGif(url!, `${reason}. Write one element for each GIF`, 'nothing')
      }
    }
    /** Vite handles small files as a part of the page, but a GIF has to become a video anyway. */
    const stays = async (file: string): Promise<boolean> => !GIF_FILE.test(file) && (await inlines(file))
    /**
     * Shows a GIF that did not become a video. Browsers move it as a poster, like in an `<img>`, so
     * people still see it.
     */
    let poster = find(tag, 'poster')
    const showGif = (file: string, src: Attribute): void => {
      const reason = whyGif(file)
      if (!reason) return
      watch(file)
      const name = report.relative(file)
      const asPoster = `it as its poster${reason.startsWith('ffmpeg') ? '' : '. Use <img> for it'}`
      if (poster) {
        const isSame = poster.file === file || GIF_URL.test(poster.value ?? '')
        return warnAboutGif(name, reason, isSame ? asPoster : 'only its poster')
      }
      if (tag.spread !== undefined || !dialect.accepts(tag.name, 'poster')) {
        return warnAboutGif(name, reason, 'nothing')
      }
      // Files in `public/` keep their URL.
      const isPublic = config.publicDir !== '' && !path.relative(config.publicDir, file).startsWith('..')
      const added =
        isPublic && src.value !== undefined
          ? dialect.attribute('poster', src.value)
          : dialect.file('poster', file)
      output.appendLeft(tag.nameEnd, ` ${added}`)
      poster = { ...src, name: 'poster' }
      warnAboutGif(name, reason, asPoster)
    }

    if (find(tag, 'vite-ignore')) return
    const sources = children.filter(({ name }) => name === 'source')
    const unheard = isUnheard(tag, code)
    const loops = find(tag, 'loop') !== undefined

    const src = find(tag, 'src')
    if (src) {
      const file = await fileOf(tag)
      if (!file || (await stays(file))) return
      const isGif = GIF_FILE.test(file)
      if (!isGif) await complete(file)
      // Without `src`, other sources or a spread would decide what plays.
      const canHaveSources = sources.length === 0 && !dynamic && tag.spread === undefined
      const list = canHaveSources ? await versions(file, { unheard, small: true, loops }) : undefined
      if (isGif && !(list ?? (await squeeze(file)))) return showGif(file, src)
      if (isGif) await complete(file)
      if (canHaveSources && !list) return
      watch(file)
      if (list && !(list.length === 1 && dialect.accepts(tag.name, 'src'))) {
        const added = sourcesFor(list, textOf(src), dialect)
        removeAttribute(output, tag, src)
        if (tag.selfClosing) output.update(tag.openEnd - 2, tag.openEnd, `>${added}</${tag.name}>`)
        else output.appendLeft(tag.openEnd, added)
        return
      }
      const single = list ? list[0]!.file : await squeeze(file)
      if (single) output.update(src.start, src.end, dialect.file('src', single))
      return
    }

    if (sources.length === 0) return
    if (dynamic) {
      const reason = 'code decides which sources it has'
      skip('', reason)
      return warnAboutCode(tag.openEnd, tag.end, reason)
    }
    if (sources.some(({ spread }) => spread !== undefined))
      return skip('', 'other attributes can replace the URLs of its sources')
    // Sources with the same condition are the same video in several formats.
    const groups = Map.groupBy(sources, (source) => {
      const media = find(source, 'media')
      return media && textOf(media)
    })
    for (const [condition, group] of groups) {
      const best =
        group.find((source) => GOOD_SOURCE.test(urlOf(source))) ??
        group.find((source) => !GIF_URL.test(urlOf(source))) ??
        group[0]!
      const file = await fileOf(best)
      if (!file || (await stays(file))) continue
      const isGif = GIF_FILE.test(file)
      if (group.length > 1 && !(await isTransparent(file)) && (await hasTransparent(group, best))) {
        // A new file would come first, and browsers would show it instead of the transparent one.
        skip('', 'only some of its sources are transparent')
        if (groups.size === 1) await complete(file, false)
        continue
      }
      if (groups.size === 1 && !isGif) await complete(file)
      if (IS_AV1.test(find(group[0]!, 'type')?.value ?? '')) {
        skip('', 'its first source is AV1 already')
        continue
      }
      const small = groups.size === 1 && condition === undefined
      const list = await versions(file, { unheard, small, loops })
      if (!list) {
        if (isGif) showGif(file, find(best, 'src')!)
        continue
      }
      if (groups.size === 1 && isGif) await complete(file)
      watch(file)
      // The original stays where it is when browsers can still need it.
      const keeps = list.at(-1)!.file === undefined
      const original = textOf(find(best, 'src')!)
      output.appendLeft(
        group[0]!.start,
        sourcesFor(keeps ? list.slice(0, -1) : list, original, dialect, condition),
      )
      if (!keeps) output.remove(best.start, best.end)
    }

    /** Whether one of the other sources is transparent. */
    async function hasTransparent(group: Tag[], best: Tag): Promise<boolean> {
      for (const source of group) {
        const own = source === best ? undefined : find(source, 'src')
        const found = own?.value === undefined ? undefined : await dialect.resolve(own.value)
        const file = own?.file ?? (found && 'file' in found ? found.file : undefined)
        if (file && !GIF_FILE.test(file) && (await isTransparent(file))) return true
      }
      return false
    }
    function urlOf(source: Tag): string {
      const own = find(source, 'src')
      return own?.file ?? own?.value ?? ''
    }
  }
}
