# Options

All options are optional. Your editor completes them and shows these descriptions. A misspelled option stops the build with a suggestion.

## Video

### `formats`

**Type:** `'auto' | ('av1' | 'h264')[]`\
**Default:** `'auto'`

The formats of new files, best first. `'auto'` uses AV1, and H.264 for browsers and devices that cannot play it. A script only gets one file, in a format that all browsers in [`build.target`](https://vite.dev/config/build-options#build-target) play. This is H.264 as long as the target contains Safari.

A list sets the formats yourself. `['h264']` makes builds much faster, and `['av1']` writes no H.264, also when a browser needs it. Only videos with less than 64 pixels on one side are always H.264, because not every device plays them as AV1.

This option is not for transparent videos. They become [HEVC and VP9](how-it-works.md#transparent-videos), because no other formats show them in all browsers.

### `quality`

**Type:** `number`\
**Default:** `94`

How close a new video has to look to the original, from 1 to 100. This is a [VMAF](https://github.com/Netflix/vmaf) score, which is made for videos. The plugin looks for the smallest file with this score. At `94`, people see no difference in normal use. Try `88` for videos behind text, and `97` for videos that people look at closely.

Very simple videos reach the score with so little data that skin and other fine textures disappear. The plugin stops before that, so their score is higher.

### `maxSize`

**Type:** `number | false`\
**Default:** `false`

The most pixels on the longer side. Larger videos get smaller, and smaller ones stay. `1920` is enough for most websites.

### `sound`

**Type:** `'auto' | boolean`\
**Default:** `'auto'`

- `'auto'` removes the sound when nobody can hear it: when the sound track is silent, and in elements with `autoplay` and `muted` that [no script can reach](how-it-works.md#sound).
- `true` always keeps it.
- `false` always removes it.

### `streaming`

**Type:** `{ minSeconds?: number } | boolean`\
**Default:** `false`

Lets browsers change between several qualities of a long video while it plays. So it starts soon with a slow connection too, and gets better when the connection is fast enough. This uses HLS, which needs no script. [What it does, and when it helps](how-it-works.md#long-videos).

`true` is for videos of at least 30 seconds, and `{ minSeconds: 60 }` changes this. It is off by default, because it creates many files: about 230 for 90 seconds, and 1,200 for ten minutes. Turn it on for the films of your page with [`videos`](#videos).

### `videos`

**Type:** `Record<string, VideoSettings>`\
**Default:** `{}`

Other settings for some videos, by glob. The first one that matches is used. Each can have `quality`, `maxSize`, `sound` and `streaming`.

```ts
import squeezeVideo from '@squeezekit/vite-plugin-squeeze-video'

squeezeVideo({
  videos: {
    '**/hero.mp4': { quality: 90, maxSize: 1920 },
    '**/screen-recordings/*': { quality: 97 },
    '**/film.mp4': { streaming: true },
  },
})
```

### `effort`

**Type:** `'fast' | 'balanced' | 'best'`\
**Default:** `'balanced'`

How long the encoders try to make a file smaller. All of them look the same. `'fast'` is good to try something out, and `'best'` for a last build that can take hours.

## Elements

### `small`

**Type:** `{ width?: number, screen?: number } | boolean`\
**Default:** `{ width: 1280, screen: 640 }`

A version for small screens. It is `width` pixels wide, and screens of up to `screen` CSS pixels load it. Only videos that are at least 1.4 times as wide get one, and only when it is smaller. Videos with [`streaming`](#streaming) need none. `false` turns it off, which saves up to a third of the time.

### `poster`

**Type:** `boolean`\
**Default:** `true`

Adds the first picture as `poster`, so that people see something while the video loads. An own `poster` always stays. It is AVIF when all of your browsers can show it, and WebP otherwise.

### `dimensions`

**Type:** `boolean`\
**Default:** `true`

Adds missing `width` and `height`, so that the page does not move while videos load. When your CSS sets the width of a video, it also needs [`height: auto`](how-it-works.md#what-to-know).

## Files

### `public`

**Type:** `'clean' | 'encode' | false`\
**Default:** `'clean'`

What happens to videos in `public/`. Scripts load them by their name, so the name cannot change.

- `'clean'` moves the index of MP4 files to the front. The video stays exactly the same.
- `'encode'` puts H.264 into MP4 files that keep their name. Transparent videos stay the same.
- `false` leaves them as they are.

It is better to import videos in your code. They then get the best formats, and a name with a hash.

### `include`

**Type:** `string | RegExp | (string | RegExp)[]`\
**Default:** `null`

Only change videos that match. Globs are resolved from the Vite root.

### `exclude`

**Type:** `string | RegExp | (string | RegExp)[]`\
**Default:** `null`

Never change videos that match.

## Build

### `ffmpeg`

**Type:** `string`\
**Default:** `undefined`

The path of ffmpeg. Without it, the plugin looks in this order: the variable `SQUEEZEKIT_FFMPEG`, the packages `@seydx/node-av-ffmpeg-lgpl`, `@seydx/node-av-ffmpeg` and `ffmpeg-static` in your project, and the programs of your system. A path that does not work stops the build.

### `cacheDir`

**Type:** `string`\
**Default:** `undefined`

Where finished videos are kept. Without it, this is `node_modules/.cache/squeezekit/video`. The plugin never deletes files there. [Keep it between builds](how-it-works.md#keep-the-cache).

### `concurrency`

**Type:** `number`\
**Default:** `undefined`

How many videos are created at the same time. One already uses most of the processor, and a lot of memory. Without this option, it is 2 with at least 8 processor cores, and 1 otherwise.

### `onError`

**Type:** `'fail' | 'warn'`\
**Default:** `'fail'`

What to do when a video cannot be read: stop the build, or print a warning and keep the file. A missing ffmpeg is never an error.

### `report`

**Type:** `'summary' | 'verbose' | false`\
**Default:** `'summary'`

What to print after a build. `'verbose'` lists every video with what happened to it, and why some stayed as they were. Builds that take long also show how far they are, except with `false`.

## Environment variables

They win over the options.

| Variable                       | Value                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `SQUEEZEKIT_VIDEO_DISABLE`     | `1` turns the plugin off                                                                            |
| `SQUEEZEKIT_VIDEO_CACHE_DIR`   | [`cacheDir`](#cachedir)                                                                             |
| `SQUEEZEKIT_VIDEO_CONCURRENCY` | [`concurrency`](#concurrency)                                                                       |
| `SQUEEZEKIT_FFMPEG`            | The path of ffmpeg, for all plugins that need it. The option [`ffmpeg`](#ffmpeg) wins over this one |
