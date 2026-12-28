# Working on this repository

`@squeezekit/vite-plugin-squeeze-video` is a Vite plugin that makes videos smaller. This file is for people and AI agents who change it. To use it, read [README.md](README.md).

## Commands

```bash
npm install
npm test                                     # all tests, which need ffmpeg with libsvtav1, libx264, libx265, libvpx and libvmaf
npx vp test run test/encode.test.ts          # one file
npm run check                                # formatting, lint and types
npm run fix                                  # fix formatting and lint
npm run build                                # dist/, with tsdown
node playground/build.mjs                    # a page as five kinds of browsers see it, after npm run build
node playground/compare.mjs video.mp4        # a page to see the difference
```

Run `npm run check` and `npm test` before you say that something is done. After changes to encoders or markup, also open all pages of the playground in Chrome and in Safari. `window.report` has the numbers: `pictures` have to be much smaller than `other`, or a jump leads to the wrong picture. In `glass`, the first pixel of each pair has to be `0, 0, 0, 0`, and the second one orange. Otherwise a transparent video got a background.

## Code

| File               | Task                                                                           |
| ------------------ | ------------------------------------------------------------------------------ |
| `src/index.ts`     | Entry. Returns four Vite plugins: scripts, components, output, and GIFs in dev |
| `src/tools.ts`     | What the `squeezekit` command uses from this package                           |
| `src/options.ts`   | Option types with their editor documentation, defaults and checks              |
| `src/context.ts`   | What the steps share in one build, the cache, and when an original stays       |
| `src/analyze.ts`   | Reads what ffmpeg says about a video                                           |
| `src/plan.ts`      | Decides on the size, the sound and the whole pictures of a new file            |
| `src/hdr.ts`       | Creates the table that turns HDR colors into normal ones                       |
| `src/gif.ts`       | Reads the times of a GIF, and whether the page is visible through it           |
| `src/alpha.ts`     | Finds out whether a video is transparent, and gives hidden parts a color       |
| `src/hevc.ts`      | Joins the colors and the transparency to one HEVC video for Safari             |
| `src/search.ts`    | Finds the strongest compression that looks like the original                   |
| `src/encode.ts`    | The settings of ffmpeg                                                         |
| `src/mp4.ts`       | Moves the index of MP4 files, removes notes, repairs AV1, and reads the codec  |
| `src/fragments.ts` | Cuts a finished MP4 file into the parts of a stream                            |
| `src/stream.ts`    | Writes the playlists and the parts                                             |
| `src/poster.ts`    | The first picture as an image                                                  |
| `src/markup.ts`    | Changes `<video>` elements, the same for all file types                        |
| `src/report.ts`    | What is printed during and after a build                                       |
| `playground/`      | Plays built videos and compares them with the originals                        |

`@squeezekit/core` finds elements in HTML, JSX, Vue and Svelte, it finds ffmpeg, and it encodes images.

## Rules

- The license is BUSL-1.1, see [the license in simple words](https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/license.md). Do not call the project open source. Do not copy code from other projects, because company licenses are sold.
- Do not change the terms in `LICENSE` below the parameters. The Business Source License forbids it.
- ffmpeg is a program of the user. Never bring it along, and never let a build fail because it is missing.
- Leave an element or a file as it is when something about it is unusual, and say why in the report.
- Videos for tests are made by code. Do not add recordings to the repository.
- Only add dependencies that are maintained and have a permissive license, such as MIT or Apache 2.0.
- Never delete files from the cache of a user.
- Write short sentences in simple English.

## Things that are easy to get wrong

- ffmpeg writes a wrong `sdtp` list into AV1 files. Safari and QuickTime then stop at one picture after a jump, and Chrome does not. `repairAv1` in `src/mp4.ts` removes it. Without a look at the pictures in Safari, nobody would notice.
- Safari only plays AV1 with a chip for it, so it says yes on one device and no on another. `AV1` in `src/context.ts` does not contain it.
- The AV1 decoder of Apple fails when a side has less than 64 pixels, although Safari says that it plays the file. It then tries no other source. `SMALLEST_AV1` in `src/context.ts` leaves such files out.
- Old browsers ignore `media` on videos and take the first file they can play. The large files have to come first.
- VMAF likes smooth pictures. It says that everything is fine when skin loses its texture. `careful` in `src/encode.ts` is the limit, chosen by eye. Look at enlarged faces before you change it.
- VMAF compares pictures by their time. Rounding makes it compare the wrong ones at 29.97 pictures per second, so `NUMBERED` gives each one a number.
- H.264 files depend on the number of threads, so it is always 8. AV1 files do not.
- The VP9 decoder of ffmpeg ignores `-skip_frame nokey`. `src/analyze.ts` counts whole pictures with a filter for packets.
- Browsers guess the colors of an H.264 video from its size when the file does not say them. Chrome and Firefox take SD below 720 rows, and Apple's decoder only below about 480. AV1 files get no guess. So `plan.ts` writes the colors into AV1 files and into smaller versions, but not into H.264 files of the same size.
- The filters for HDR in ffmpeg are different in each build, and many builds have none. `src/hdr.ts` creates a table for `lut3d` instead, so the colors are the same everywhere. Raise `HDR_VERSION` when it changes, and not `VERSION`, which would encode all other videos again.
- Gray only stays gray because `lut3d` reads the table with `tetrahedral`. Look at skin, a sunset and strong colors when you change the table, and compare HLG with PQ.
- No browser plays a GIF in a `<video>`, also not Safari. The original can never be in a list, and an element that keeps its GIF needs it as the poster and a warning. Browsers move GIFs in posters.
- ffmpeg says that a GIF is not transparent when a picture does not cover everything, or when an earlier one was cleared. Browsers show the page there. `src/gif.ts` finds this out without ffmpeg.
- ffmpeg 9.1 ignores its options for short times in GIFs (`-min_delay` and `-default_delay`). `withBrowserTimes` writes the right times into a copy instead.
- The last picture of a GIF often stays longer. SVT-AV1 forgets how long, so `setts` writes it into the file. H.264 with pictures out of order (B-frames) gets a wrong end when the times are different, so `inOrder` in `src/encode.ts` turns them off. Look at the length of one round in a browser when you change something there.
- No filter for the dots of a GIF. We tried `nlmeans`, `bilateral` and others. With the same distance to the original recording, the files were not smaller, and soft patterns such as those of hills were gone.
- Videos of GIFs say that their colors are sRGB and not BT.709. Safari shows gray too light otherwise.
- Raise `GIF_VERSION` when a GIF gives another file, and not `VERSION`.
- VMAF 3.2.1 crashes when a side has 16 pixels or less, and sometimes at 18. At 32x32, the score of the same two files changes by 5 and more from run to run. So `chooseQuality` only measures from 34 pixels on.
- VMAF 3.2.1 also gives slightly other scores each time when the width is 8 more than a multiple of 16, such as 40, 72 or 360. The difference is up to 0.3 below 128 pixels, about 0.01 at 360x640, and gone from 600 pixels on.
- Safari plays VP9 with alpha, but with a background. Chrome plays HEVC with alpha, and only shows it without a background on a Mac. So the HEVC file comes first with a type that only Safari takes: `video/quicktime; codecs="hvc1"`. Chrome refuses QuickTime, and Firefox refuses `hvc1` without its details. `CLEAR_TYPES` in `src/context.ts` has these types. Test each change with `<source>` elements in all browsers, and not only with `canPlayType`.
- A transparent video gets all files or none. With only one of them, some browsers show a background.
- `libx265` of most builds of ffmpeg cannot write transparency, although `ffmpeg -h encoder=libx265` lists `yuva420p`. `hevc_videotoolbox` can, but only on a Mac. So `src/hevc.ts` joins two normal videos. It throws when an encoder does something that it does not know.
- The two videos for HEVC need the same kind of picture at each moment. x265 changes the order of B-frames when a scene changes, also with `scenecut=0:b-adapt=0`. So `bframes=0` is right, although logos get 12% larger.
- The usual decoders of ffmpeg leave out the transparency of VP9 and VP8. `Alpha.decoder` has the right one, and `decoderOf` has to come before every `-i`.
- ffmpeg says `yuv420p` for HEVC with alpha until it decodes a picture. `alphaLayer` in `src/alpha.ts` reads the settings of the file instead, also for old results in the cache.
- HEVC files can say that their colors are premultiplied. Safari ignores this, and many of Apple's own files say it and are not. So the plugin ignores it too, and a new file looks like the original in Safari.
- From ffmpeg 8.1 on, `premultiply` and `unpremultiply` do nothing when ffmpeg thinks that the colors are right already, and with two inputs they do not work. Look at the pixels after each change to these filters.
- Files have anything under their transparent parts, and encoders spend data on it. `filled` in `src/alpha.ts` puts the colors of the edge there. Black would make edges dark.
- VMAF knows no transparency. `onBoth` compares the pictures in front of black and in front of white.
- Raise `ALPHA_VERSION` when a transparent video gives other files, and not `VERSION`.
- Encoders write down how bright an HDR original is, also when the colors are normal ones. `sidedata=mode=delete` removes this.
- Old files in the cache know nothing new about a video. `about.json` has the same key as before, so a new field of `Analysis` can be missing.
- Chrome and Edge always start a stream with the smallest version, and look at the connection after each part. Four parts of one second at the start get people to a good quality sooner. `cutAt` in `src/fragments.ts` has the times, and `CUTS` tells them to the encoder. Both have to be the same.
- Safari starts with the first version in the playlist, so the smallest one comes first. With the largest one first, an AV1 film started after 3.2 instead of 1.0 seconds at 8 Mbit/s.
- One playlist only has one codec. Edge 159 stops with an error when it changes between AV1 and H.264.
- Safari does not try the next `<source>` after a playlist that it cannot decode. So `type` has to name the codecs. Chrome then refuses the one with AV1, although it could play it.
- Safari stops a stream where its sound ends. `fillSound` adds silence, and refuses sound that is much longer than the pictures.
- Each part is its own file. With parts of one large file, Edge refuses videos from another domain, and it loads more than it needs.
- ffmpeg shows the pictures of a cut file with H.264 two pictures too late, also when it cut the file itself. Browsers do not. Compare the order of the pictures and not their first time.
- The parts of a stream are written in `writeBundle` and not with `emitFile`. Vite would print a line for each of them. `generateBundle` only emits them when nothing is written to the disk.
- Vite does not know `.m3u8` files. They need `?url`, or components cannot import them.
- Raise `STREAM_VERSION` when a playlist or a part changes. `CUTS` is a part of the cache key by itself.
- ffmpeg needs a real file for MP4, because it goes back to the start to write the index.
- The key of the cache has no version of ffmpeg on purpose. Raise `VERSION` in `src/context.ts` when the same options give other files. Also delete the cache of the playground, or you look at old files.
- Names such as `Lavf` or `Lavc` in a file change with every version of ffmpeg. `PLAIN` in `src/encode.ts` removes them.
- Vue turns `<video src>` and `<video poster>` into imports. `Dialect.accepts` knows this.
- Vue names scoped styles by the code of a component, so it gets the short name of a file and not the path of the cache.
- A hidden window of WebKit does not finish a jump in a video that played by itself, also with originals. The playground opens such videos again.
- Vite copies only one of several files with the same content. Tests need different videos.
- Somebody can use the plugin twice. `created` in `src/context.ts` knows the files of all instances.
- `sideEffects: false` in `package.json` also counts for files in this folder. The playground has its own `package.json`, or its pages would be empty.

`docs/options.md` has to match `src/options.ts`. `test/docs.test.ts` checks this, and also examples and links in the documents.
