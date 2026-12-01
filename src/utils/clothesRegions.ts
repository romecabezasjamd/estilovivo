// Cálculos puros (sin navegador) del recorte de ropa: se prueban en clothesRegions.test.ts.

/** Clases del modelo «selfie multiclass» de MediaPipe. */
export const LABEL = { background: 0, hair: 1, bodySkin: 2, faceSkin: 3, clothes: 4, others: 5 } as const

export type PieceKind = 'full' | 'top' | 'bottom' | 'shoes'

export interface Verdict {
  kind: 'worn' | 'no-person' | 'no-clothes'
  person: number
  clothes: number
}

/** ¿Hay una persona con ropa puesta? (si no, es una prenda suelta y se usa el recorte de fondo de siempre). */
export function classify(labels: Uint8Array): Verdict {
  const n = labels.length || 1
  let person = 0, clothes = 0
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i]
    if (l === LABEL.hair || l === LABEL.bodySkin || l === LABEL.faceSkin) person++
    else if (l === LABEL.clothes) clothes++
  }
  const p = person / n, c = clothes / n
  if (p < 0.01) return { kind: 'no-person', person: p, clothes: c }
  if (c < 0.03) return { kind: 'no-clothes', person: p, clothes: c }
  return { kind: 'worn', person: p, clothes: c }
}

/** Decide si el píxel [i] (fila [y], clase [label]) pertenece a la pieza. */
export type Keep = (label: number, i: number, y: number) => boolean

export interface Box { x: number; y: number; w: number; h: number; count: number }

/** Caja que encierra los píxeles que cumplen [keep] en la franja [y0, y1). */
export function pieceBounds(labels: Uint8Array, w: number, h: number, keep: Keep, y0 = 0, y1 = h): Box | null {
  let minX = w, minY = h, maxX = -1, maxY = -1, count = 0
  const top = Math.max(0, Math.floor(y0)), bottom = Math.min(h, Math.ceil(y1))
  for (let y = top; y < bottom; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      if (!keep(labels[row + x], row + x, y)) continue
      count++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (count === 0) return null
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, count }
}

export type RGB = [number, number, number]

export interface Split { row: number; up: RGB; down: RGB }

export interface Bands {
  top: [number, number]
  bottom: [number, number]
  shoes: [number, number]
  /** Si arriba y abajo tienen colores distintos: los colores para repartir píxel a píxel la zona de la cintura. */
  waist: Split | null
}

export interface PoseLines { shoulderY: number; hipY: number; ankleY: number | null }

const isWear = (l: number) => l === LABEL.clothes || l === LABEL.others

/**
 * Franjas verticales donde está cada prenda. La cintura se busca donde más cambia el color cerca de la cadera
 * (si no cambia, la cadera de la postura); el inicio de los zapatos, en el hueco del tobillo o en el cambio de color.
 * Sin postura se usan proporciones típicas sobre la altura de la ropa.
 */
export function garmentBands(labels: Uint8Array, w: number, h: number, pose: PoseLines | null, rgba?: Uint8ClampedArray): Bands {
  const all = pieceBounds(labels, w, h, l => l === LABEL.clothes)
  const y0 = all ? all.y : 0
  const y1 = all ? all.y + all.h : h
  const H = Math.max(1, y1 - y0)
  const colorAt = (from: number, to: number) => (rgba ? colorSplit(rgba, labels, w, h, from, to) : null)
  const feetAt = (from: number, to: number, fallback: number) =>
    gapRow(labels, w, h, from, to) ?? colorAt(from, to)?.row ?? fallback

  const usePose = !!pose && pose.hipY > pose.shoulderY + 4
  let waistFrom: number, waistTo: number, waistFallback: number, feetFrom: number, feetTo: number, feetFallback: number
  if (pose && pose.hipY > pose.shoulderY + 4) {
    const torso = pose.hipY - pose.shoulderY
    waistFrom = pose.hipY - torso * 0.3; waistTo = pose.hipY + torso * 0.3; waistFallback = pose.hipY + torso * 0.05
    if (pose.ankleY != null && pose.ankleY > pose.hipY + torso * 0.5) {
      feetFrom = pose.ankleY - torso * 0.35; feetTo = pose.ankleY + torso * 0.2; feetFallback = pose.ankleY - torso * 0.02
    } else {
      feetFrom = y1 - H * 0.2; feetTo = y1 - H * 0.03; feetFallback = y1 - H * 0.1
    }
  } else {
    waistFrom = y0 + H * 0.3; waistTo = y0 + H * 0.55; waistFallback = y0 + H * 0.45
    feetFrom = y0 + H * 0.8; feetTo = y0 + H * 0.97; feetFallback = y0 + H * 0.9
  }
  const waist = colorAt(waistFrom, waistTo)
  const waistRow = waist?.row ?? waistFallback
  const feet = Math.max(waistRow + 1, feetAt(feetFrom, feetTo, feetFallback))
  return { top: [usePose ? 0 : y0, waistRow], bottom: [waistRow, feet], shoes: [feet, h], waist }
}

/**
 * Hueco entre el pantalón y los zapatos (el tobillo al aire): la fila más baja de [from, to) casi sin ropa,
 * con ropa por encima y por debajo. Null si no hay hueco (medias, pantalón largo…).
 */
export function gapRow(labels: Uint8Array, w: number, h: number, from: number, to: number): number | null {
  const a = Math.max(0, Math.floor(from)), b = Math.min(h, Math.ceil(to))
  if (b - a < 3) return null
  const counts: number[] = []
  for (let y = a; y < b; y++) {
    let c = 0
    for (let x = 0; x < w; x++) if (isWear(labels[y * w + x])) c++
    counts.push(c)
  }
  const max = Math.max(...counts)
  if (max === 0) return null
  const limit = Math.max(1, max * 0.04)
  for (let j = counts.length - 1; j > 0; j--) {
    if (counts[j] > limit) continue
    const above = counts.slice(0, j).some(c => c > limit * 3)
    const below = counts.slice(j + 1).some(c => c > limit * 3)
    if (above && below) return a + j
  }
  return null
}

/**
 * Fila entre [from, to) donde más cambia el color medio de la ropa (p. ej. camiseta negra → vaquero azul), con los
 * colores de arriba y de abajo. Null si el cambio es pequeño (un conjunto del mismo color).
 */
export function colorSplit(rgba: Uint8ClampedArray, labels: Uint8Array, w: number, h: number, from: number, to: number, minDist = 45): Split | null {
  const a = Math.max(1, Math.floor(from)), b = Math.min(h - 1, Math.ceil(to))
  if (b - a < 4) return null
  const k = Math.max(3, Math.round(h * 0.03))
  const lo = Math.max(0, a - k), hi = Math.min(h, b + k)
  const sr = new Float64Array(hi - lo), sg = new Float64Array(hi - lo), sb = new Float64Array(hi - lo), n = new Float64Array(hi - lo)
  for (let y = lo; y < hi; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (!isWear(labels[i])) continue
      sr[y - lo] += rgba[i * 4]; sg[y - lo] += rgba[i * 4 + 1]; sb[y - lo] += rgba[i * 4 + 2]; n[y - lo]++
    }
  }
  const mean = (from: number, to: number): RGB | null => {
    let r = 0, g = 0, bl = 0, c = 0
    for (let y = Math.max(lo, from); y < Math.min(hi, to); y++) { r += sr[y - lo]; g += sg[y - lo]; bl += sb[y - lo]; c += n[y - lo] }
    return c < 4 ? null : [r / c, g / c, bl / c]
  }
  let best = -1, split: Split | null = null
  for (let y = a; y < b; y++) {
    const up = mean(y - k, y), down = mean(y, y + k)
    if (!up || !down) continue
    const d = dist(up, down)
    if (d > best) { best = d; split = { row: y, up, down } }
  }
  return best >= minDist ? split : null
}

export const dist = (p: RGB, q: RGB) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])

/** Píxeles y franja de cada pieza (la parte de arriba hasta la cintura, la de abajo hasta los pies…). */
export function pieceKeeps(bands: Bands, h: number): Record<PieceKind, { keep: Keep; y0: number; y1: number; feet?: boolean }> {
  const clothes = (l: number) => l === LABEL.clothes
  return {
    top: { keep: clothes, y0: bands.top[0], y1: bands.top[1] },
    bottom: { keep: clothes, y0: bands.bottom[0], y1: bands.bottom[1] },
    shoes: { keep: isWear, y0: bands.shoes[0], y1: bands.shoes[1], feet: true },
    full: { keep: clothes, y0: 0, y1: h },
  }
}

/**
 * Limpia la máscara de una pieza: quita los trozos sueltos pequeños (motas, un trozo de otra prenda) y, si [feetOnly],
 * se queda solo con lo que llega hasta abajo (los zapatos, no el bajo del pantalón que asoma encima).
 */
export function cleanMask(mask: Uint8Array, w: number, h: number, feetOnly = false, minFraction = 0.03): void {
  const n = w * h
  const comp = new Int32Array(n).fill(-1)
  const sizes: number[] = [], bottoms: number[] = []
  for (let s = 0; s < n; s++) {
    if (!mask[s] || comp[s] >= 0) continue
    const id = sizes.length
    let size = 0, bottom = 0
    const q = [s]
    comp[s] = id
    while (q.length) {
      const i = q.pop()!
      size++
      const x = i % w, y = (i - x) / w
      if (y > bottom) bottom = y
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]
      for (const j of nb) if (j >= 0 && mask[j] && comp[j] < 0) { comp[j] = id; q.push(j) }
    }
    sizes.push(size); bottoms.push(bottom)
  }
  if (sizes.length === 0) return
  const total = sizes.reduce((a, b) => a + b, 0)
  const lowest = Math.max(...bottoms)
  const keep = sizes.map((size, id) =>
    size >= total * minFraction && (!feetOnly || bottoms[id] >= lowest - h * 0.2))
  for (let i = 0; i < n; i++) if (mask[i] && !keep[comp[i]]) mask[i] = 0
}

/**
 * Rellena los huecos cerrados de dentro de la prenda (una mano delante de la camiseta, un bolso…) con los colores de
 * alrededor, de fuera hacia dentro. Solo huecos pequeños (hasta [maxHoleFraction] de la prenda): lo que queda muy
 * tapado no se inventa. Modifica [mask] (1 = prenda) y [rgba] en el sitio; devuelve cuántos píxeles ha rellenado.
 */
export function fillHoles(mask: Uint8Array, rgba: Uint8ClampedArray, w: number, h: number, maxHoleFraction = 0.08): number {
  const n = w * h
  let area = 0
  for (let i = 0; i < n; i++) area += mask[i]
  if (area === 0) return 0
  // Lo que no es prenda y toca el borde de la caja es fondo, no hueco
  const outside = new Uint8Array(n)
  const stack: number[] = []
  const seed = (i: number) => { if (!mask[i] && !outside[i]) { outside[i] = 1; stack.push(i) } }
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x) }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1) }
  while (stack.length) {
    const i = stack.pop()!
    const x = i % w, y = (i - x) / w
    if (x > 0) seed(i - 1)
    if (x < w - 1) seed(i + 1)
    if (y > 0) seed(i - w)
    if (y < h - 1) seed(i + w)
  }
  // Huecos: grupos de píxeles cerrados; solo se rellenan los pequeños
  const seen = new Uint8Array(n)
  let filled = 0
  for (let start = 0; start < n; start++) {
    if (mask[start] || outside[start] || seen[start]) continue
    const hole: number[] = []
    const q = [start]
    seen[start] = 1
    while (q.length) {
      const i = q.pop()!
      hole.push(i)
      const x = i % w, y = (i - x) / w
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]
      for (const j of nb) if (j >= 0 && !mask[j] && !outside[j] && !seen[j]) { seen[j] = 1; q.push(j) }
    }
    if (hole.length > area * maxHoleFraction) continue
    // De fuera hacia dentro: cada píxel toma la media de sus vecinos ya conocidos
    let pending = hole
    while (pending.length) {
      const next: number[] = []
      const done: number[] = []
      for (const i of pending) {
        const x = i % w, y = (i - x) / w
        let r = 0, g = 0, b = 0, c = 0
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy
          if ((dx || dy) && xx >= 0 && yy >= 0 && xx < w && yy < h) {
            const j = yy * w + xx
            if (mask[j]) { r += rgba[j * 4]; g += rgba[j * 4 + 1]; b += rgba[j * 4 + 2]; c++ }
          }
        }
        if (c === 0) { next.push(i); continue }
        rgba[i * 4] = r / c; rgba[i * 4 + 1] = g / c; rgba[i * 4 + 2] = b / c; rgba[i * 4 + 3] = 255
        done.push(i)
      }
      if (done.length === 0) break
      for (const i of done) mask[i] = 1
      filled += done.length
      pending = next
    }
  }
  return filled
}

/**
 * Marca como prenda los huecos cerrados de dentro de la máscara (que no tocan el borde de la imagen), si no son
 * más grandes que [maxHoleFraction] de la prenda. Solo toca la máscara, no los colores.
 */
export function closeHoles(mask: Uint8Array, w: number, h: number, maxHoleFraction = 0.35): number {
  const n = w * h
  let area = 0
  for (let i = 0; i < n; i++) area += mask[i]
  if (area === 0) return 0
  const seen = new Uint8Array(n)
  // Fondo conectado con el borde: no es hueco
  const stack: number[] = []
  const seed = (i: number) => { if (!mask[i] && !seen[i]) { seen[i] = 1; stack.push(i) } }
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x) }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1) }
  while (stack.length) {
    const i = stack.pop()!
    const x = i % w, y = (i - x) / w
    if (x > 0) seed(i - 1)
    if (x < w - 1) seed(i + 1)
    if (y > 0) seed(i - w)
    if (y < h - 1) seed(i + w)
  }
  let filled = 0
  for (let s = 0; s < n; s++) {
    if (mask[s] || seen[s]) continue
    const hole: number[] = []
    const q = [s]
    seen[s] = 1
    while (q.length) {
      const i = q.pop()!
      hole.push(i)
      const x = i % w, y = (i - x) / w
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]
      for (const j of nb) if (j >= 0 && !mask[j] && !seen[j]) { seen[j] = 1; q.push(j) }
    }
    if (hole.length > area * maxHoleFraction) continue
    for (const i of hole) mask[i] = 1
    filled += hole.length
  }
  return filled
}

/** Categoría del armario que se propone para cada pieza extraída. */
export const PIECE_CATEGORY: Record<PieceKind, string> = { full: 'set', top: 'top', bottom: 'bottom', shoes: 'shoes' }
