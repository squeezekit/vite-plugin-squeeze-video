// Plays every video without a noise, jumps in it, and compares its pictures with the original. The
// numbers are in `window.report`. They also show which file the browser took.
import clip from './videos/clip.mp4'

const SIZE = [480, 270]
const fixed = (value) => Number(value.toFixed(2))
const wait = (target, name) =>
  new Promise((resolve, reject) => {
    target.addEventListener(name, () => resolve(), { once: true })
    setTimeout(() => reject(new Error(`no ${name}`)), 8000)
  })

function pixels(source) {
  const canvas = Object.assign(document.createElement('canvas'), { width: SIZE[0], height: SIZE[1] })
  const context = canvas.getContext('2d', { willReadFrequently: true })
  context.drawImage(source, 0, 0, ...SIZE)
  return context.getImageData(0, 0, ...SIZE).data
}

/** The average difference of all colors, from 0 to 255. */
function difference(a, b) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return fixed((sum / a.length / 3) * 4)
}

async function open(url) {
  const video = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', src: url })
  document.body.append(video)
  if (video.readyState < 2) await wait(video, 'loadeddata')
  return video
}

async function at(video, time) {
  const done = wait(video, 'seeked')
  video.currentTime = time
  await done
  // The picture comes a little later than the event.
  await new Promise((resolve) => setTimeout(resolve, 80))
  return pixels(video)
}

async function check(element) {
  const { name } = element.dataset
  element.preload = 'auto'
  if (element.readyState < 2) await wait(element, 'loadeddata')
  const { currentSrc, poster, width, height } = element
  // Safari does not finish a jump in a video that played by itself while its window is hidden.
  const [original, video] = await Promise.all([open(`./originals/${name}.mp4`), open(currentSrc)])
  const pictures = {}
  for (const time of [0.02, 2.51, 0.9, 1.7]) {
    pictures[time] = difference(await at(original, time), await at(video, time))
  }
  const image = new Image()
  image.src = poster
  await image.decode()
  const first = await at(original, 0.001)
  const result = {
    file: currentSrc.split('/').pop(),
    size: [video.videoWidth, video.videoHeight],
    element: [width, height],
    duration: [fixed(original.duration), fixed(video.duration)],
    pictures,
    // This is how much two pictures of the same video differ.
    other: difference(first, await at(original, 2.51)),
    poster: difference(first, pixels(image)),
  }
  await at(video, 0)
  await video.play()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  result.played = fixed(video.currentTime)
  original.remove()
  video.remove()
  return result
}

/** The pixels in the corner of a transparent video, and in the middle of its circle. */
async function checkGlass(element) {
  if (element.readyState < 2) await wait(element, 'loadeddata')
  const video = await open(element.currentSrc)
  const canvas = Object.assign(document.createElement('canvas'), { width: 160, height: 90 })
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const result = { file: element.currentSrc.split('/').pop() }
  for (const time of [0.02, 1.02, 2.02]) {
    await at(video, time)
    context.clearRect(0, 0, 160, 90)
    context.drawImage(video, 0, 0, 160, 90)
    // The circle moves by one pixel with each of 30 pictures per second.
    const middle = Math.min(50 + Math.floor(time * 30), 159)
    result[time] = [2, middle].map((x) => [...context.getImageData(x, 45, 1, 1).data])
  }
  video.remove()
  return result
}

const failed = (error) => String(error)
const report = { width: innerWidth }
window.report = (async () => {
  for (const element of document.querySelectorAll('video[data-name]')) {
    report[element.dataset.name] = await check(element).catch(failed)
  }
  report.glass = await checkGlass(document.querySelector('#glass')).catch(failed)
  report.script = await open(clip).then((video) => [clip.split('/').pop(), video.videoWidth], failed)
  document.body.append(
    Object.assign(document.createElement('pre'), { textContent: JSON.stringify(report, null, 2) }),
  )
  return report
})()
