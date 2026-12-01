// Recorte inteligente de ropa con MediaPipe (Google, licencia Apache 2.0).
// El modelo «selfie multiclass» separa en cada foto: fondo, pelo, piel, cara, ROPA y accesorios.
// Todo se calcula en el navegador: la foto no sale del dispositivo. El modelo y el motor se sirven
// desde nuestro propio servidor (sin terceros) y el navegador los guarda tras la primera vez.
import type { ImageSegmenter } from '@mediapipe/tasks-vision'
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url'
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url'
import modelUrl from '../assets/models/selfie_multiclass_256x256.tflite?url'
import { classify, cleanMask, fillHoles, garmentBands, pieceBounds, pieceKeeps, LABEL, type Bands, type Keep, type PieceKind } from './clothesRegions'
import type { BodyPose } from './poseDetection'
import { cropToContent } from './canvasCrop'

export type { PieceKind }

export interface Segmentation {
  w: number
  h: number
  /** Clase de cada píxel (ver LABEL). */
  labels: Uint8Array
  /** Foto a la misma escala que la máscara. */
  canvas: HTMLCanvasElement
  /** Escala aplicada a la foto original (para pasar coordenadas de la postura). */
  scale: number
}

export interface ExtractedPiece extends PieceImages {
  kind: PieceKind
  label: string
}

let segmenterPromise: Promise<ImageSegmenter> | null = null

function getSegmenter(): Promise<ImageSegmenter> {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const { ImageSegmenter } = await import('@mediapipe/tasks-vision')
      const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl }
      const make = (delegate: 'GPU' | 'CPU') => ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl, delegate },
        runningMode: 'IMAGE',
        outputCategoryMask: true,
        outputConfidenceMasks: false,
      })
      try { return await make('GPU') } catch { return await make('CPU') }
    })()
    segmenterPromise.catch(() => { segmenterPromise = null })
  }
  return segmenterPromise
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('No se pudo cargar la imagen'))
    img.src = src
  })
}

/** Deja que el navegador pinte (el aviso «Recortando…») antes de un cálculo largo. */
// Con la pestaña o la app en segundo plano no hay fotogramas: el temporizador garantiza que nunca se quede esperando
const nextFrame = () => new Promise<void>(r => {
  let done = false
  const go = () => { if (!done) { done = true; r() } }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go)
  setTimeout(go, 60)
})

export async function segment(src: string, maxSize = 1024): Promise<Segmentation> {
  const [segmenter, img] = await Promise.all([getSegmenter(), loadImage(src)])
  const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight))
  const w = Math.max(1, Math.round(img.naturalWidth * scale))
  const h = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w; canvas.height = h
  canvas.getContext('2d')!.drawImage(img, 0, 0, w, h)
  await nextFrame()
  const result = segmenter.segment(canvas)
  try {
    const mask = result.categoryMask
    if (!mask) throw new Error('Sin máscara')
    const raw = mask.getAsUint8Array()
    let labels: Uint8Array
    if (mask.width === w && mask.height === h) {
      labels = new Uint8Array(raw)
    } else {
      // Por si el modelo devuelve otra resolución: vecino más cercano
      labels = new Uint8Array(w * h)
      for (let y = 0; y < h; y++) {
        const sy = Math.min(mask.height - 1, Math.floor((y * mask.height) / h))
        for (let x = 0; x < w; x++) labels[y * w + x] = raw[sy * mask.width + Math.min(mask.width - 1, Math.floor((x * mask.width) / w))]
      }
    }
    return { w, h, labels, canvas, scale }
  } finally {
    result.close()
  }
}

export interface PieceImages {
  /** Prenda sin fondo, recortada justo a su tamaño. */
  dataUrl: string
  /** Para «Retocar»: la foto original de la zona (con margen) y la prenda sin fondo en esa misma zona. */
  editSource: string
  editCutout: string
}

/**
 * Recorta de la foto los píxeles que cumplen [keep] dentro de la franja [y0, y1): quita trozos sueltos, rellena los
 * huecos pequeños de dentro de la prenda (una mano, un bolso) con los colores de alrededor y suaviza el borde.
 * Null si casi no hay nada.
 */
export function cutPieceImages(seg: Segmentation, keep: Keep, y0 = 0, y1 = seg.h, minFraction = 0.004, feetOnly = false, wholeImage = false): PieceImages | null {
  const { w, h, labels, canvas } = seg
  const b = pieceBounds(labels, w, h, keep, y0, y1)
  if (!b || b.count < w * h * minFraction) return null
  // Zona con margen amplio: así al retocar se pueden recuperar trozos que se quedaron fuera
  const pad = Math.round(Math.max(b.w, b.h) * 0.12)
  const x = wholeImage ? 0 : Math.max(0, b.x - pad), y = wholeImage ? 0 : Math.max(0, b.y - pad)
  const cw = wholeImage ? w : Math.min(w - x, b.w + pad * 2), ch = wholeImage ? h : Math.min(h - y, b.h + pad * 2)
  const top = Math.max(0, Math.floor(y0)), bottom = Math.min(h, Math.ceil(y1))
  const mask = new Uint8Array(cw * ch)
  for (let yy = 0; yy < ch; yy++) {
    const gy = y + yy
    if (gy < top || gy >= bottom) continue
    for (let xx = 0; xx < cw; xx++) {
      const gi = gy * w + x + xx
      if (keep(labels[gi], gi, gy)) mask[yy * cw + xx] = 1
    }
  }
  const source = document.createElement('canvas')
  source.width = cw; source.height = ch
  source.getContext('2d')!.drawImage(canvas, x, y, cw, ch, 0, 0, cw, ch)
  const out = document.createElement('canvas')
  out.width = cw; out.height = ch
  const octx = out.getContext('2d')!
  octx.drawImage(source, 0, 0)
  const img = octx.getImageData(0, 0, cw, ch)
  cleanMask(mask, cw, ch, feetOnly)
  fillHoles(mask, img.data, cw, ch)
  octx.putImageData(img, 0, 0)
  // Borde suavizado
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = cw; maskCanvas.height = ch
  const mctx = maskCanvas.getContext('2d')!
  const md = mctx.createImageData(cw, ch)
  for (let i = 0; i < mask.length; i++) if (mask[i]) md.data[i * 4 + 3] = 255
  mctx.putImageData(md, 0, 0)
  const soft = document.createElement('canvas')
  soft.width = cw; soft.height = ch
  const sctx = soft.getContext('2d')!
  if ('filter' in sctx) sctx.filter = 'blur(1.2px)'
  sctx.drawImage(maskCanvas, 0, 0)
  octx.globalCompositeOperation = 'destination-in'
  octx.drawImage(soft, 0, 0)
  const tight = cropToContent(out)
  if (!tight) return null
  return { dataUrl: tight, editSource: source.toDataURL('image/jpeg', 0.92), editCutout: out.toDataURL('image/png') }
}

export function cutPiece(seg: Segmentation, keep: Keep, y0 = 0, y1 = seg.h, minFraction = 0.004, feetOnly = false): string | null {
  return cutPieceImages(seg, keep, y0, y1, minFraction, feetOnly)?.dataUrl ?? null
}

/**
 * Si la foto es de una persona con la ropa puesta (un selfie en el espejo, una foto de modelo de tienda…),
 * devuelve solo la ropa sin fondo, cara, piel ni móvil. Si no hay persona (prenda sobre la cama), devuelve null
 * para usar el recorte de fondo de siempre.
 */
/** Para «Retocar» en el probador: la foto entera y la ropa recortada del mismo tamaño (null si no hay persona). */
export async function wornClothesForRetouch(src: string): Promise<{ source: string; cutout: string } | null> {
  const seg = await segment(src)
  if (classify(seg.labels).kind !== 'worn') return null
  const r = cutPieceImages(seg, l => l === LABEL.clothes, 0, seg.h, 0.004, false, true)
  return r ? { source: r.editSource, cutout: r.editCutout } : null
}

export async function cutoutWornClothes(src: string): Promise<string | null> {
  const seg = await segment(src)
  if (classify(seg.labels).kind !== 'worn') return null
  return cutPiece(seg, l => l === LABEL.clothes)
}

const PIECE_LABEL: Record<PieceKind, string> = {
  full: 'Conjunto completo',
  top: 'Parte de arriba',
  bottom: 'Parte de abajo',
  shoes: 'Zapatos',
}

/**
 * «Extraer prendas»: de una foto de cuerpo entero saca la parte de arriba, la de abajo, los zapatos
 * y el conjunto completo, cada uno sin fondo. Usa la postura del cuerpo para saber dónde corta cada prenda.
 */
export async function extractGarments(src: string): Promise<{ pieces: ExtractedPiece[]; reason?: 'no-person' | 'no-clothes' }> {
  const seg = await segment(src)
  const verdict = classify(seg.labels)
  if (verdict.kind === 'no-person') return { pieces: [], reason: 'no-person' }
  if (verdict.kind === 'no-clothes') return { pieces: [], reason: 'no-clothes' }
  let pose: BodyPose | null = null
  try {
    const { detectBodyPose } = await import('./poseDetection')
    pose = await detectBodyPose(src)
  } catch { pose = null }
  const rgba = seg.canvas.getContext('2d')!.getImageData(0, 0, seg.w, seg.h).data
  const bands: Bands = garmentBands(seg.labels, seg.w, seg.h, pose && {
    shoulderY: pose.shoulderCenter.y * seg.scale,
    hipY: pose.hipCenter.y * seg.scale,
    ankleY: ankleY(pose) != null ? ankleY(pose)! * seg.scale : null,
  }, rgba)
  await nextFrame()
  const pieces: ExtractedPiece[] = []
  const add = (kind: PieceKind, img: PieceImages | null) => { if (img) pieces.push({ kind, label: PIECE_LABEL[kind], ...img }) }
  const keeps = pieceKeeps(bands, seg.h)
  add('top', cutPieceImages(seg, keeps.top.keep, keeps.top.y0, keeps.top.y1))
  add('bottom', cutPieceImages(seg, keeps.bottom.keep, keeps.bottom.y0, keeps.bottom.y1))
  add('shoes', cutPieceImages(seg, keeps.shoes.keep, keeps.shoes.y0, keeps.shoes.y1, 0.0015, true))
  add('full', cutPieceImages(seg, keeps.full.keep))
  return { pieces }
}

function ankleY(pose: BodyPose): number | null {
  const a = [pose.leftAnkle, pose.rightAnkle].filter(k => (k.score ?? 0) > 0.3)
  return a.length ? a.reduce((s, k) => s + k.y, 0) / a.length : null
}
