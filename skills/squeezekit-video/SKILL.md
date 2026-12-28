---
name: squeezekit-video
description: Set up, configure and debug @squeezekit/vite-plugin-squeeze-video, a Vite plugin that makes videos smaller at build time with ffmpeg (AV1, H.264, HLS streaming, transparent videos, VMAF quality search, posters, versions for small screens). Use it when a project built with Vite or Vite+ has MP4, MOV, WebM or other video files, large animated GIFs, transparent videos, films and other long videos, background or hero videos, slow video starts or layout shift around videos, and when the code mentions @squeezekit/vite-plugin-squeeze-video or squeezeVideo.
---

# SqueezeKit video plugin

`@squeezekit/vite-plugin-squeeze-video` finds videos in `<video>` elements and scripts during `vite build`. It writes AV1 and H.264 files that look like the original, a smaller version for phones and a poster. The source code and the original files stay the same.

## Set it up

1. Check the requirements: Vite 8 or later (or Vite+) and Node.js 26 or later. Do not install it with an older Vite.
2. Install it: `npm install -D @squeezekit/vite-plugin-squeeze-video`, or the same with the package manager of the project. Tell the user about the license: it is free for people and for companies with up to US $500,000 a year and up to 50 people, and larger companies need a [paid license](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md).
3. Add it to the Vite config, next to the plugins that are already there. The order does not matter.

   ```ts
   import { defineConfig } from 'vite'
   import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'

   export default defineConfig({
     plugins: [squeezeVideo()],
   })
   ```

4. Check ffmpeg with `ffmpeg -version`. If it is missing, ask the user to install it: `brew install ffmpeg` on macOS, `winget install ffmpeg` on Windows, `sudo apt install ffmpeg` on Ubuntu. Add it to the build server too.
5. Make sure that the CSS has `height: auto` for videos whose width it sets.
6. Tell the user that the first build takes long, and run it with enough time. A line every 10 seconds shows how far it is. Do not stop it because it looks slow.
7. Set up the cache of the build server, as in [how it works](references/how-it-works.md#keep-the-cache). Without it, every build encodes everything again.
8. Read the summary. Use `report: 'verbose'` to see why a video stayed as it was.

Start without options. The defaults suit most projects.

## Choose settings

| Goal                                          | Setting                                                 |
| --------------------------------------------- | ------------------------------------------------------- |
| Faster builds                                 | `effort: 'fast'`, `small: false` or `formats: ['h264']` |
| A video behind text                           | `videos: { '**/background/*': { quality: 88 } }`        |
| Product videos and screen recordings          | `videos: { '**/product.mov': { quality: 97 } }`         |
| A video in 4K on a normal page                | `maxSize: 1920`                                         |
| A button that turns on the sound              | `sound: true`                                           |
| No poster                                     | `poster: false`                                         |
| A film or a lecture                           | `videos: { '**/film.mp4': { streaming: true } }`        |
| Smaller files in `public/` with the same name | `public: 'encode'`                                      |
| Leave a video alone                           | `exclude: '**/raw/*'`                                   |

Read [references/options.md](references/options.md) for every option, its type and default, and the environment variables. Do not guess option names: a wrong one stops the build. [references/how-it-works.md](references/how-it-works.md) explains the limits.

## Replace large GIFs

A GIF in a `<video>` becomes AV1 and H.264, which are often less than a tenth of the size. Suggest this for animated GIFs in `<img>` elements, and change them when the user agrees:

```html
<video src="./demo.gif" autoplay loop muted playsinline aria-label="What it shows"></video>
```

Write the `alt` text into `aria-label`, and keep the file. In React, the attributes are `autoPlay` and `playsInline`. The import of the GIF has to be in the same file as the `<video>`. Keep the `<img>` for GIFs with one picture, and for those where the build warns that they cannot become a video. CSS rules for `img` do not count for the new element.

## Transparent videos

A transparent video or GIF in a `<video>` becomes HEVC for Safari and VP9 for all other browsers. Give the plugin the best original, such as ProRes 4444 in a `.mov` file, and write one `<video src>`. Check that `ffmpeg -encoders` lists `libx265`, `libvpx-vp9` and `libopus`. Otherwise these videos stay as they are.

An import alone gets one URL, and no single file is right for all browsers. So put the import and the `<video>` into the same file.

## Long videos

A film of some minutes takes long to start with a slow connection. `streaming` creates several qualities with HLS, and Safari, Chrome and Edge change between them while the video plays. No script and no player library is needed. Firefox gets one of the normal files.

1. Turn it on for the films, and not for the whole project: `videos: { '**/film.mp4': { streaming: true } }`. Videos under 30 seconds stay normal files, and `minSeconds` changes this.
2. Use a `<video>` element with the file. A script that loads the URL gets a normal file. A `loop` turns the stream off.
3. Add `preload="none"` when many visitors do not press play. Chrome and Edge load about 12 seconds otherwise.
4. Tell the user that the output gets about twice as large, with hundreds of files. The folders next to a playlist have to stay where they are.

If the project already uses a service or a library for streaming, such as hls.js, leave it as it is.

## Common mistakes

- Caching `node_modules/.cache` before `npm ci`, which deletes it. Restore the cache after the installation.
- Reading `video.src` in a script. Use `video.currentSrc`.
- Exporting HDR videos from an iPhone without HDR first. The plugin already gives them normal colors. If the user wants to keep the HDR, add the video to `exclude`.
- Changing the order or the `type` of the two sources of a transparent video. `video/quicktime` is right for the MP4 file. Safari would show a background otherwise.
- Turning on `streaming` for short videos or for videos in the background. One file is better for them.
- Looking for smaller videos in `vite dev`. They are only created in a build. GIF files in a `<video>` are the exception.
- Passing the URL of a GIF to a component with a `<video>`. The plugin only sees GIF files that the element names itself.

## Check the result

After a build, look for several `<source>` elements in the `<video>`. In Chrome, `document.querySelector('video').currentSrc` should be the AV1 file, or a playlist (`.m3u8`) with `streaming`. Play the video, and jump to the middle of it.
