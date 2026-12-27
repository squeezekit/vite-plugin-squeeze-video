import type MagicString from 'magic-string'
import { find, type Attribute, type ChangeElement, type Dialect, type Tag } from '@squeezekit/core/markup'
import type { Context, Version } from './context.ts'

/** Containers that usually have the best quality. People often add a WebM file for its size. */
const GOOD_SOURCE = /\.(?:mov|mp4|m4v|mkv|avi)(?:[?#]|$)/i
const IS_AV1 = /\bav0?1\b/i
/** With one of these, a script or a person can turn on the sound: `id`, `ref`, `onClick` or `bind:muted`. */
const REACHABLE = /^(?:id|ref|controls|on.+|v-on|v-model|(?:Bind|On|Use)Directive|AttachTag)$/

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
  { options, report, versions, squeeze, details, inlines }: Context,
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
        skip(src.value ?? '', 'other attributes can replace its URL')
        return undefined
      }
      if (src.file) return src.file
      if (src.value === undefined) {
        skip('', 'its URL is only known at runtime')
        return undefined
      }
      const resolved = await dialect.resolve(src.value)
      if ('file' in resolved) return resolved.file
      skip(src.value, resolved.skip)
      return undefined
    }
    const textOf = ({ start, end }: Attribute): string => code.slice(start, end)
    /** Adds a poster and the size. Other attributes can contain them already. */
    const complete = async (file: string): Promise<void> => {
      const { poster: wantsPoster, dimensions: wantsSize } = options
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

    if (find(tag, 'vite-ignore')) return
    const sources = children.filter(({ name }) => name === 'source')
    const unheard = isUnheard(tag, code)

    const src = find(tag, 'src')
    if (src) {
      const file = await fileOf(tag)
      if (!file || (await inlines(file))) return
      await complete(file)
      // Without `src`, other sources or a spread would decide what plays.
      const canHaveSources = sources.length === 0 && !dynamic && tag.spread === undefined
      const list = canHaveSources ? await versions(file, { unheard, small: true }) : undefined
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
    if (dynamic) return skip('', 'code decides which sources it has')
    if (sources.some(({ spread }) => spread !== undefined))
      return skip('', 'other attributes can replace the URLs of its sources')
    // Sources with the same condition are the same video in several formats.
    const groups = Map.groupBy(sources, (source) => {
      const media = find(source, 'media')
      return media && textOf(media)
    })
    for (const [condition, group] of groups) {
      const best = group.find((source) => GOOD_SOURCE.test(urlOf(source))) ?? group[0]!
      const file = await fileOf(best)
      if (!file || (await inlines(file))) continue
      if (groups.size === 1) await complete(file)
      if (IS_AV1.test(find(group[0]!, 'type')?.value ?? '')) {
        skip('', 'its first source is AV1 already')
        continue
      }
      const list = await versions(file, { unheard, small: groups.size === 1 && condition === undefined })
      if (!list) continue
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

    function urlOf(source: Tag): string {
      const own = find(source, 'src')
      return own?.file ?? own?.value ?? ''
    }
  }
}
