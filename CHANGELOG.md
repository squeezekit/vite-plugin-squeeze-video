# Changelog

This project follows [Semantic Versioning](https://semver.org).

## Unreleased

- Videos with less than 64 pixels on one side are always H.264 now, also with [`formats: ['av1']`](docs/options.md#formats) and when all browsers of the project play AV1. Before, builds stopped with the ffmpeg of Ubuntu 26.04, and in rare cases with other versions, such as at a GIF with 2x2 pixels
- On Windows, the message about a missing ffmpeg counted some videos twice

## 0.4.0

- Adds the option `streaming` for long videos. Browsers change between several qualities while the video plays, so it starts soon with a slow connection too. This uses HLS in AV1 and H.264, which Safari, Chrome and Edge play without a script. All other browsers get the same files as before. It is off by default
- Makes transparent videos smaller, and keeps their transparency. `<video src="./logo.mov">` gets HEVC for Safari and VP9 for all other browsers, with a transparent poster. This works for ProRes 4444, QuickTime Animation, PNG, VP9, VP8, HEVC with alpha and GIF. It needs an ffmpeg with `libx265` and `libvpx-vp9`. Without them, transparent videos stay as they are
- Videos that could be transparent, but are not in any picture, become AV1 and H.264 now. Before, they stayed as they were
- Fixes HEVC videos with alpha, which are the transparent videos for Safari. Before, they lost their transparency and got a background
- An element with transparent and other sources stays as it is. Before, browsers could show the wrong file
- Turns GIF files in `<video>` elements into AV1 and H.264, for example `<video src="./demo.gif" autoplay loop muted playsinline>`. In `vite dev`, they become quick videos. A GIF that cannot become a video is shown as the poster, with a warning that says why
- Fixes builds that stopped at very small videos. With 32 pixels or less on one side, a video gets the usual quality, because VMAF cannot measure it
- Videos with less than 64 pixels on one side only get H.264. Newer Apple devices could not play the AV1 file, and showed nothing
- Turns HDR videos, such as those from iPhones, into videos with normal colors. Before, they stayed as they were. They also get a poster now
- Leaves Dolby Vision videos without a normal picture as they are. Before, they got wrong colors
- Works better with Nuxt: finds videos in `public/`, encodes each video once instead of twice, and does not make browsers load all formats of a video early

## 0.3.0

The first version. It starts with 0.3.0, because all SqueezeKit packages start with the same number.

- Writes AV1 and H.264 for `<video>` elements in HTML, React, Vue and Svelte, and for videos that scripts load
- Looks for the smallest file that looks like the original, measured with VMAF
- Adds a version for small screens, a poster, `width` and `height`
- Removes sound that nobody can hear
- Moves the index of MP4 files to the front, also without ffmpeg
