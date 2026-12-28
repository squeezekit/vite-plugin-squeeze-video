# How it works

1. **Find videos.** The plugin sees `mp4`, `m4v`, `mov`, `webm`, `mkv`, `avi` and `ogv` files in `<video>` elements, in imports, in `import.meta.glob`, in `new URL('./intro.mp4', import.meta.url)` and in `public/`. It sees `gif` files only in `<video>` elements.
2. **Look.** ffmpeg reads the size, the colors and the sound of each video.
3. **Choose the quality.** Some parts of the video are encoded and compared with the original, until the smallest file with the right score is found.
4. **Encode.** ffmpeg writes AV1 and H.264, for large and for small screens. [Transparent videos](#transparent-videos) become HEVC and VP9.
5. **Compare.** A new file that replaces the original has to be at least 15% smaller, because the video loses a little every time. An AV1 file is only used when it is at least 10% smaller than the H.264 file.
6. **Write.** The results go to a cache.

In `vite dev`, only [GIF files](#gif-files) in `<video>` elements change.

## Keep the cache

Videos take long to encode, but only once. The results are in `node_modules/.cache/squeezekit/video`. A build server usually starts without this folder, and would encode everything again.

With GitHub Actions, add this between the installation and the build:

```yaml
- uses: actions/cache@v6
  with:
    path: node_modules/.cache/squeezekit
    key: squeezekit-${{ github.run_id }}
    restore-keys: squeezekit-
```

The key is new every time, so that new videos are saved too. `npm ci` deletes `node_modules`, so restore the cache after it.

Other build servers keep some folders between builds. If `node_modules/.cache` is not one of them, set [`cacheDir`](options.md#cachedir) or the variable `SQUEEZEKIT_VIDEO_CACHE_DIR` to a folder that they keep.

**Build servers without ffmpeg.** When all videos are in the cache, the build needs no ffmpeg. You can build on your own computer, and commit the cache: set `cacheDir: 'video-cache'` and add this folder to Git. The names of files in the cache come from the content of the original and from your settings, so they are the same on every computer.

While a long build runs, a line every 10 seconds shows how far it is:

```
[@squeezekit/vite-plugin-squeeze-video] src/intro.mp4 as AV1, 1920x1080: 42%
```

Builds are faster with [`effort: 'fast'`](options.md#effort), [`small: false`](options.md#small) or [`formats: ['h264']`](options.md#formats). A video that is larger than any screen should get a [`maxSize`](options.md#maxsize).

## Elements and scripts

An element offers several files, and the browser takes the first one that fits:

```html
<video poster="/assets/intro-Dk2.webp" width="1920" height="1080" controls>
  <source src="/assets/intro-C1x.mp4" type="video/mp4; codecs='av01…'" media="(min-width: 641px)" />
  <source src="/assets/intro-B8q.mp4" type="video/mp4; codecs='avc1…'" media="(min-width: 641px)" />
  <source src="/assets/intro-small-Fz4.mp4" type="video/mp4; codecs='av01…'" />
  <source src="/assets/intro-small-A7n.mp4" type="video/mp4; codecs='avc1…'" />
</video>
```

Old browsers ignore `media` and take the first file they can play. They get the large one, and it works too.

If you wrote `<source>` elements yourself, the plugin uses the best original of them, and the others stay. Sources with their own `media` get new formats, but no small version.

A script only gets one URL. That is why it gets a format that all browsers in `build.target` can play.

| Browser                                               | AV1                     | H.264 |
| ----------------------------------------------------- | ----------------------- | ----- |
| Chrome 70, Edge 121, Firefox 67                       | Yes                     | Yes   |
| Safari 17 on newer devices, such as iPhone 15 Pro, M3 | Yes, with a chip for it | Yes   |
| Other Safari                                          | No                      | Yes   |

## Sound

A video in the background of a page often has a sound track that nobody ever hears. The plugin removes it when the element has `autoplay` and `muted`, and nothing on the element shows that a script or a person could turn the sound on. These are `controls`, `id`, `ref`, events such as `onClick`, and attributes that code sets.

A script can still find the element in another way, for example with `document.querySelector('video')`. If your page has a button for the sound, set [`sound: true`](options.md#sound) for this video.

AAC with up to 200 kbit/s is copied without a change. Everything else becomes AAC. The VP9 file of a transparent video gets Opus instead, because WebM files cannot contain AAC.

## GIF files

A GIF in a `<video>` becomes AV1 and H.264, with a poster and a size like all other videos:

```html
<video src="./demo.gif" autoplay loop muted playsinline></video>
```

This also works with a `<source>`, and in React, Vue and Svelte with an imported GIF. The plugin does not add attributes such as `loop`:

- `autoplay` and `muted` start the video. `playsinline` is for iPhones, which would open it on the full screen.
- `loop` repeats it. The video contains one round, and the plugin does not read how often the GIF repeats.
- A `<video>` has no `alt`. Describe it with `aria-label`.

You decide with the element. A GIF in an `<img>` stays the task of [`squeezeImages()`](https://github.com/squeezekit/vite-plugin-squeeze-images), and the two plugins work together. An import alone also stays a GIF, because most scripts show it in an `<img>`. So write the `<video>` and the import into the same file. A component that gets the URL from somewhere else, such as `<Player src={demo}>`, would show nothing. The same is true when code chooses between GIFs, so write one element for each.

**Speed.** Each picture stays as long as browsers show it in the GIF. They use 0.1 seconds for pictures that say 0 or 0.01 seconds.

**Quality.** The new files look like the GIF, but its fine dots get softer. If you still have the recording that the GIF was made from, use that. It looks better, and it can be smaller: the AV1 file of a film clip had 96 kB instead of 134 kB.

**No browser plays a GIF in a `<video>`.** That is why the original is never in the list of files, and why a video is also created when it is not much smaller. In `vite dev`, the plugin creates one quick video, or two for a transparent GIF, which takes about a second for each GIF. Its quality is not measured, so look at a build before you judge it.

**Some GIFs cannot become a video.** Then the element shows the GIF as its poster, also with [`poster: false`](options.md#poster). Chrome, Edge and Safari move it there as in an `<img>`, so your page still works. A warning says why it happened:

| GIF                                                     | What to do                      |
| ------------------------------------------------------- | ------------------------------- |
| Transparent, and ffmpeg paints a color into empty parts | Use `<img>`                     |
| Transparent, in a library                               | Use `<img>`                     |
| With only one picture                                   | Use `<img>`                     |
| No ffmpeg, or an encoder is missing                     | Install it, also for `vite dev` |

The first kind is rare. Its pictures do not cover the whole GIF, and nothing in the file says that the rest is transparent.

A `<video>` that already has a poster keeps it, and only shows that. In a library, the script contains one H.264 file as text, as Vite does it with all files.

## Transparent videos

No format with transparency works in all browsers. So a transparent video becomes two files:

```html
<video poster="/assets/logo-Dk2.webp" width="800" height="600" autoplay loop muted playsinline>
  <source src="/assets/logo-C1x.mp4" type="video/quicktime; codecs='hvc1'" />
  <source src="/assets/logo-B8q.webm" type="video/webm; codecs='vp9'" />
</video>
```

| Browser               | HEVC in MP4                                    | VP9 in WebM            |
| --------------------- | ---------------------------------------------- | ---------------------- |
| Safari 13 and later   | Transparent                                    | Plays, with background |
| Chrome, Edge, Firefox | With background on many systems, or not at all | Transparent            |

A browser takes the first file that it can play, and does not look for transparency. That is why the order and the types are important. Safari has to see its file first. The type of this file says QuickTime and a short name for HEVC, although it is an MP4 file. Safari accepts this, and all other browsers go on to the next file. Keep both when you copy the markup to another place.

This works for transparent videos of these kinds: ProRes 4444, QuickTime Animation and PNG in `.mov` files, VP9 and VP8 in `.webm` files, HEVC with alpha from Apple's tools, and [GIF files](#gif-files). Many files could be transparent, but no picture is. These become AV1 and H.264 like all other videos.

- **The poster is transparent too.**
- **Edges stay clean.** The plugin compares the new video with the original in front of black and in front of white. Files often contain other colors under their transparent parts, such as the room behind a person. New files get the colors of the edge there.
- **All files or none.** ffmpeg needs `libx265` and `libvpx-vp9`, and `libopus` for sound. When one of them is missing, transparent videos stay as they are, and a warning says so. With only one new file, some visitors would see a background.
- **Scripts get one URL**, and no single file is right for all browsers. So a transparent video in an import alone stays as it is. When [`build.target`](https://vite.dev/config/build-options#build-target) contains no Safari, scripts and elements get one VP9 file.
- **Your own pair of files works too.** If you wrote one `<source>` for Safari and one for the others, the new files come first. An element whose sources are not all transparent stays as it is.

## HDR videos

iPhones and other phones record in HDR by default. These videos have light that is brighter than white, and colors that most screens do not have. Each browser changes them in its own way, and they often look too dark or too pale. The plugin turns them into videos with normal colors, which look the same everywhere.

- Dark and normal parts keep their light. White paper gets 90% of the brightest signal, and the rest is for the sun, lamps and reflections.
- Gray stays gray, and skin keeps its color.
- Colors that normal screens do not have get weaker until they fit. Very bright light also gets a little whiter.

This works for HLG, for PQ (also called HDR10), and for Dolby Vision from phones, which contains one of the two. The poster gets the same colors.

**The original is not in the list of files.** Browsers would also choose it on normal screens. The new files replace it even when they are larger, because their colors are right on more screens. People with an HDR screen see a normal video. To keep the HDR of a video, use [`exclude`](options.md#exclude).

Videos in `public/` only change with [`public: 'encode'`](options.md#public).

## Videos that stay as they are

| Video                                 | Why                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------- |
| Transparent, in a script or `public/` | It has only one URL, and [Safari needs its own file](#transparent-videos) |
| Transparent and HDR                   | The new colors are only made for normal videos                            |
| Dolby Vision without a normal picture | Only special players know its colors. Streaming services use it           |
| HDR with unusual colors               | ffmpeg cannot read them correctly                                         |
| Interlaced                            | Old recordings for TV need other steps first                              |
| Under 4 kB                            | Vite puts them into the page or script                                    |
| With a query, such as `intro.mp4?x=1` | Another plugin may handle it                                              |

The report says why a video stayed. For GIF files, there is [another list](#gif-files). MP4 files that stay still get their index at the front.

## Without ffmpeg

The build never fails because ffmpeg is missing. It prints one warning with the command to install it. MP4 files still get their index at the front, but no poster and no size. [GIF files](#gif-files) are shown as posters.

Use ffmpeg 8 or later. Some builds of it lack a part. Without `libx264`, your own file is the one for devices that cannot play AV1. Without `libsvtav1`, there is only H.264. Without `libvmaf`, the plugin cannot measure and uses a careful quality, so files are a little larger. This is the case with the ffmpeg of Ubuntu. Without the filter `lut3d`, HDR videos stay as they are. Without `libx265` or `libvpx-vp9`, [transparent videos](#transparent-videos) stay.

## What to know

**CSS.** The plugin adds `width` and `height`. If your CSS makes a video narrower, it needs the right height too, as with images:

```css
video {
  max-width: 100%;
  height: auto;
}
```

**The URL in scripts.** An element with several files has no `src`. Read `video.currentSrc` instead of `video.src`. If a script sets `video.src`, it wins over all `<source>` elements.

**Scrolling.** Some pages move through a video while people scroll. This only works well when a file has many whole pictures. If your original has at least two per second, new files get as many. Others have one every 5 seconds.

**More than 60 pictures per second.** Screens cannot show them, so new files have at most 60.

**Changes of the screen.** Browsers choose a file when the page loads. They do not load the large one when somebody turns the phone.

**Colors.** Safari shows videos and images with slightly different colors, so a poster can look a little different there. Some videos do not say which colors they use, and browsers guess. For a video of 480 to 719 rows, Apple devices guess in another way than others, and AV1 can then look a little different from the original. Programs for video editing write the colors down when they export a video.

**Notes.** New files contain no title and no place. Phones write the place of a recording into videos, and the plugin also removes this from MP4 files that stay.

**Long videos.** Films and lectures need streaming with several qualities, such as HLS. This plugin does not do that.
