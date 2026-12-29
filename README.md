<img src="https://raw.githubusercontent.com/squeezekit/vite-plugin-squeeze-video/main/.github/brand/banner.png" width="100%" alt="Squeeze Video: smaller videos at build time" />

# @squeezekit/vite-plugin-squeeze-video

Makes the videos of a Vite project smaller, without a visible difference. You use your files as always, and the build does the rest.

_Part of [SqueezeKit](https://github.com/squeezekit), a family of Vite plugins that make websites lighter._

**Free for personal projects and small companies.** Companies with more than US $500,000 a year or more than 50 people [need a license](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md).

## Install

```bash
npm install -D @squeezekit/vite-plugin-squeeze-video
```

Then add the plugin to your Vite config:

```ts
import { defineConfig } from 'vite'
import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'

export default defineConfig({
  plugins: [squeezeVideo()],
})
```

It needs Vite 8 or later (or Vite+) and Node.js 26 or later.

It also needs [ffmpeg](https://ffmpeg.org), which you install yourself:

| System  | Command                   |
| ------- | ------------------------- |
| macOS   | `brew install ffmpeg`     |
| Windows | `winget install ffmpeg`   |
| Ubuntu  | `sudo apt install ffmpeg` |

Without ffmpeg, the build still works. Videos then stay as they are, and MP4 files only start faster.

**The first build takes long.** On a computer with 10 processor cores, a video of 20 seconds in 1920x1080 took 95 seconds. Results stay in a cache, so the next builds are fast. [Keep this cache on your build server](docs/how-it-works.md#keep-the-cache).

## What it does

- **AV1 and H.264.** `<video src="intro.mp4">` gets AV1, and H.264 for devices that cannot play it. This works in HTML, React, Vue and Svelte.
- **Looks first.** The plugin tries several qualities, measures the difference with VMAF, and takes the smallest file that looks like the original.
- **Small screens.** Phones get a version with fewer pixels.
- **Long videos.** With [`streaming`](#long-videos), browsers change between several qualities while a film plays.
- **Normal colors.** HDR videos, such as those from iPhones, look right on all screens.
- **GIF files.** `<video src="demo.gif">` gets real videos, which are often less than a tenth of the size.
- **Transparent videos.** They get one file for Safari and one for all other browsers, because no format works in both.
- **Posters.** Videos show their first picture while they load. Missing `width` and `height` are added, so the page does not move.
- **No sound that nobody hears.** Videos in the background of a page lose their sound track.
- **Starts fast.** MP4 files get their index at the front, so browsers can play them while they load.
- **Loses nothing twice.** An MP4 file is only replaced when the new one is much smaller.

`vite dev` uses the original files. Only GIF files in a `<video>` become quick videos there, because no browser plays them.

## Results

Four videos of 2 to 4 seconds, with the default options:

| Video                     | Original | AV1      | H.264   |
| ------------------------- | -------- | -------- | ------- |
| Nature, 1920x1080         | 16.75 MB | 2.83 MB  | 4.09 MB |
| The same, 1280x720        |          | 1.32 MB  | 2.13 MB |
| Person outside, 1600x2160 | 8.87 MB  | 411 kB   | 1.07 MB |
| Musician, 1280x360        | 1.22 MB  | 167 kB   | 265 kB  |
| Test picture, 640x360     | 231 kB   | not used | 186 kB  |

The first build took 49 seconds on a computer with 10 processor cores, and the second one 0.1 seconds.

To see the difference, run `node playground/compare.mjs your-video.mp4` in this repository. It writes a page with the original on one side and the new video on the other.

## GIF files

Write a `<video>` instead of an `<img>`, and the GIF becomes a video:

```html
<video src="./demo.gif" autoplay loop muted playsinline></video>
```

Three examples, with the default options:

| GIF                                    | Original | Animated WebP | AV1    | H.264  |
| -------------------------------------- | -------- | ------------- | ------ | ------ |
| Film clip, 480x270, 4 seconds          | 3.22 MB  | 1.30 MB       | 134 kB | 232 kB |
| Screen recording, 792x416, 8 seconds   | 712 kB   | 220 kB        | 54 kB  | 82 kB  |
| Simple animation, 480x360, 2.4 seconds | 224 kB   | 163 kB        | 28 kB  | 31 kB  |

The animated WebP is what [`squeezeImages()`](https://github.com/squeezekit/vite-plugin-squeeze-images) creates for an `<img>`. Transparent GIFs become [transparent videos](#transparent-videos). A few GIFs [cannot become videos](docs/how-it-works.md#gif-files), and a warning says so. Use `<img>` for them.

## Transparent videos

Export the video with transparency, for example as ProRes 4444, and use it like any other:

```html
<video src="./logo.mov" autoplay loop muted playsinline></video>
```

Four examples of 3 seconds, with the default options:

| Video                                  | Original | HEVC for Safari | VP9 for others |
| -------------------------------------- | -------- | --------------- | -------------- |
| Animated logo, 800x600, QuickTime      | 7.83 MB  | 323 kB          | 235 kB         |
| The same as WebM                       | 796 kB   | 361 kB          | 262 kB         |
| The same as GIF, 400x300               | 487 kB   | 135 kB          | 88 kB          |
| People cut out, 640x360, ProRes, sound | 26.79 MB | 312 kB          | 299 kB         |

The animated WebP of the GIF has 277 kB. [How transparent videos work](docs/how-it-works.md#transparent-videos), and why the order of the two files is important.

## Long videos

A film can be too large for a slow connection. With the option [`streaming`](docs/options.md#streaming), it gets several qualities, and browsers change between them while it plays. This uses HLS and needs no script:

```ts
import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'

squeezeVideo({
  videos: {
    '**/film.mp4': { streaming: true },
  },
})
```

How long a demanding film of 90 seconds in 1920x1080 took to start in Edge:

| Connection | One file        | With `streaming` |
| ---------- | --------------- | ---------------- |
| 1.5 Mbit/s | Over 16 seconds | 1.1 seconds      |
| 4 Mbit/s   | 6.3 seconds     | 0.5 seconds      |
| 40 Mbit/s  | 0.3 seconds     | 0.2 seconds      |

Safari, Chrome and Edge play the stream, and Firefox takes one of the normal files. The first seconds are less sharp, and the build creates many files. [When it helps, and what it costs](docs/how-it-works.md#long-videos).

## Settings for some videos

```ts
import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'

squeezeVideo({
  maxSize: 1920,
  videos: {
    '**/background/*': { quality: 88, sound: false },
    '**/product.mov': { quality: 97 },
  },
})
```

## Documentation

- [All options](docs/options.md)
- [How it works, and its limits](docs/how-it-works.md)
- [Changelog](CHANGELOG.md)

### For AI assistants

The package contains a skill that teaches your coding assistant to set up and configure the plugin. Run this once after you install the package:

```bash
npx skills sync --include @squeezekit/vite-plugin-squeeze-video
```

There is also an [llms.txt](llms.txt) with a short summary and links to all documentation.

## Roadmap

Everything that was planned here is done. If you need something else, please [open an issue](https://github.com/squeezekit/vite-plugin-squeeze-video/issues).

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The source code is public under the [Business Source License 1.1](LICENSE):

- **Free** for you and for companies with up to US $500,000 a year and up to 50 people.
- **Larger companies** need a [license](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md#prices), from US $49 a month. The [bundle](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md#prices) with all SqueezeKit packages costs as much as two of them.
- You cannot offer the plugin, or a copy of it, as a competing product.
- Each version changes to the MIT license four years after its release.

[The license in simple words](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md).
