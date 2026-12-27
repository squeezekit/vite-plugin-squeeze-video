# How it works

1. **Find videos.** The plugin sees `mp4`, `m4v`, `mov`, `webm`, `mkv`, `avi` and `ogv` files in `<video>` elements, in imports, in `import.meta.glob`, in `new URL('./intro.mp4', import.meta.url)` and in `public/`.
2. **Look.** ffmpeg reads the size, the colors and the sound of each video.
3. **Choose the quality.** Some parts of the video are encoded and compared with the original, until the smallest file with the right score is found.
4. **Encode.** ffmpeg writes AV1 and H.264, for large and for small screens.
5. **Compare.** A new file that replaces the original has to be at least 15% smaller, because the video loses a little every time. An AV1 file is only used when it is at least 10% smaller than the H.264 file.
6. **Write.** The results go to a cache.

Nothing changes in `vite dev`.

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

AAC with up to 200 kbit/s is copied without a change. Everything else becomes AAC.

## Videos that stay as they are

| Video                                 | Why                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------ |
| Transparent                           | H.264 cannot be transparent, and Safari needs another format than Chrome |
| HDR, which iPhones record by default  | The colors would look wrong on other screens                             |
| Interlaced                            | Old recordings for TV need other steps first                             |
| Under 4 kB                            | Vite puts them into the page or script                                   |
| With a query, such as `intro.mp4?x=1` | Another plugin may handle it                                             |

To use an HDR video from an iPhone, export it without HDR first, for example with a video editor.

The report says why a video stayed. MP4 files that stay still get their index at the front.

## Without ffmpeg

The build never fails because ffmpeg is missing. It prints one warning with the command to install it. MP4 files still get their index at the front, but no poster and no size.

Use ffmpeg 8 or later. Some builds of it lack a part. Without `libx264`, your own file is the one for devices that cannot play AV1. Without `libsvtav1`, there is only H.264. Without `libvmaf`, the plugin cannot measure and uses a careful quality, so files are a little larger. This is the case with the ffmpeg of Ubuntu.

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
