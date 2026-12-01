// Recorte de una prenda SUELTA (sobre la cama, colgada en una percha, en el suelo…) con MediaPipe «Magic Touch»
// (Google, licencia Apache 2.0): se le indica un punto de la foto (el centro, donde suele estar la prenda) y separa
// el objeto que hay ahí, aunque tenga el mismo color que el fondo (camiseta blanca sobre pared blanca).
// Funciona dentro del dispositivo; el modelo se sirve desde nuestro servidor.
import type { InteractiveSegmenterLegacy as InteractiveSegmenter } from '@mediapipe/tasks-vision'
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url'
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url'
import modelUrl from '../assets/models/magic_touch.tflite?url'
import { cleanMask, closeHoles } from './clothesRegions'

let segPromise: Promise<InteractiveSegmenter> | null = null

function getSegmenter(): Promise<InteractiveSegmenter> {
  if (!segPromise) {
    segPromise = (async () => {
      // Versión «Legacy» (una sola llamada): es la que funciona con el modelo Magic Touch de un único archivo
      const { InteractiveSegmenterLegacy: InteractiveSegmenter } = await import('@mediapipe/tasks-vision')
      const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl }
      const make = (delegate: 'GPU' | 'CPU') => InteractiveSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl, delegate },
        outputCategoryMask: true,
        outputConfidenceMasks: false,
      })
      try { return await make('GPU') } catch { return await make('CPU') }
    })()
    segPromise.catch(() => { segPromise = null })
  }
  return segPromise
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('img'))
    img.src = src
  })
}

export interface ObjectCut {
  /** Prenda sin fondo, recortada justo a su tamaño. */
  dataUrl: string
  /** Para «Retocar»: la foto y la prenda sin fondo del mismo tamaño. */
  source: string
  cutout: string
  /** Parte de la foto que ocupa la prenda (0–1). */
  coverage: number
}

/**
 * Recorta el objeto que hay en el punto (px, py) (proporciones 0–1; por defecto el centro). Null si lo que sale
 * no parece una prenda (casi nada, o casi toda la foto).
 */
export async function cutoutObject(src: string, px = 0.5, py = 0.5, maxSize = 900): Promise<ObjectCut | null> {
  const [segmenter, img] = await Promise.all([getSegmenter(), loadImage(src)])
  const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight))
  const w = Math.max(1, Math.round(img.naturalWidth * scale))
  const h = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w; canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, w, h)

  let mask: Uint8Array
  const res = segmenter.segment(canvas, { keypoint: { x: px, y: py } })
  try {
    const m = res.categoryMask
    if (!m) return null
    const raw = m.getAsUint8Array()
    mask = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) {
      const sy = Math.min(m.height - 1, Math.floor((y * m.height) / h))
      for (let x = 0; x < w; x++) {
        // En Magic Touch el objeto elegido es la categoría 0 y el resto 255
        const v = raw[sy * m.width + Math.min(m.width - 1, Math.floor((x * m.width) / w))]
        mask[y * w + x] = v === 0 ? 1 : 0
      }
    }
  } finally {
    res.close()
  }

  cleanMask(mask, w, h, false, 0.05)
  closeHoles(mask, w, h, 0.35)
  let count = 0
  for (let i = 0; i < mask.length; i++) count += mask[i]
  const coverage = count / (w * h)
  if (coverage < 0.03 || coverage > 0.97) return null

  // Borde suavizado
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = w; maskCanvas.height = h
  const mctx = maskCanvas.getContext('2d')!
  const md = mctx.createImageData(w, h)
  for (let i = 0; i < mask.length; i++) if (mask[i]) md.data[i * 4 + 3] = 255
  mctx.putImageData(md, 0, 0)
  const soft = document.createElement('canvas')
  soft.width = w; soft.height = h
  const sctx = soft.getContext('2d')!
  if ('filter' in sctx) sctx.filter = 'blur(1px)'
  sctx.drawImage(maskCanvas, 0, 0)
  const out = document.createElement('canvas')
  out.width = w; out.height = h
  const octx = out.getContext('2d')!
  octx.drawImage(canvas, 0, 0)
  octx.globalCompositeOperation = 'destination-in'
  octx.drawImage(soft, 0, 0)

  const { cropToContent } = await import('./canvasCrop')
  const tight = cropToContent(out)
  if (!tight) return null
  return { dataUrl: tight, source: canvas.toDataURL('image/png'), cutout: out.toDataURL('image/png'), coverage }
}
