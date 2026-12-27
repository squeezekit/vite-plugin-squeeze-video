# Changelog

This project follows [Semantic Versioning](https://semver.org).

## 0.3.0

The first version. It starts with 0.3.0, because all SqueezeKit packages start with the same number.

- Writes AV1 and H.264 for `<video>` elements in HTML, React, Vue and Svelte, and for videos that scripts load
- Looks for the smallest file that looks like the original, measured with VMAF
- Adds a version for small screens, a poster, `width` and `height`
- Removes sound that nobody can hear
- Moves the index of MP4 files to the front, also without ffmpeg
