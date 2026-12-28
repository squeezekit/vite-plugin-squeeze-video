# Changelog

This project follows [Semantic Versioning](https://semver.org).

## Unreleased

- Turns GIF files in `<video>` elements into AV1 and H.264, for example `<video src="./demo.gif" autoplay loop muted playsinline>`. In `vite dev`, they become quick videos. A GIF that cannot become a video is shown as the poster, with a warning that says why
- Fixes builds that stopped at videos with 16 pixels or less on one side
- Videos with less than 64 pixels on one side only get H.264. Newer Apple devices could not play the AV1 file, and showed nothing
- Turns HDR videos, such as those from iPhones, into videos with normal colors. Before, they stayed as they were. They also get a poster now
- Leaves Dolby Vision videos without a normal picture as they are. Before, they got wrong colors

## 0.3.0

The first version. It starts with 0.3.0, because all SqueezeKit packages start with the same number.

- Writes AV1 and H.264 for `<video>` elements in HTML, React, Vue and Svelte, and for videos that scripts load
- Looks for the smallest file that looks like the original, measured with VMAF
- Adds a version for small screens, a poster, `width` and `height`
- Removes sound that nobody can hear
- Moves the index of MP4 files to the front, also without ffmpeg
