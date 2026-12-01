import { describe, expect, it } from 'vitest'
import { LABEL, classify, cleanMask, closeHoles, colorSplit, fillHoles, gapRow, garmentBands, pieceBounds } from '../clothesRegions'

/** Foto falsa de 10×20: cara arriba, ropa en el medio, fondo alrededor. */
function person(): Uint8Array {
  const w = 10, h = 20
  const l = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    if (y < 3 && x >= 4 && x <= 5) l[i] = LABEL.faceSkin
    else if (y >= 3 && y < 19 && x >= 3 && x <= 6) l[i] = LABEL.clothes
  }
  return l
}

describe('clothesRegions', () => {
  it('distingue una persona vestida de una prenda suelta', () => {
    expect(classify(person()).kind).toBe('worn')
    const flat = new Uint8Array(200).fill(LABEL.clothes)
    expect(classify(flat).kind).toBe('no-person')
    const onlyFace = new Uint8Array(200).fill(LABEL.faceSkin)
    expect(classify(onlyFace).kind).toBe('no-clothes')
  })

  it('calcula la caja de la ropa dentro de una franja', () => {
    const b = pieceBounds(person(), 10, 20, l => l === LABEL.clothes)
    expect(b).toMatchObject({ x: 3, y: 3, w: 4, h: 16, count: 64 })
    const band = pieceBounds(person(), 10, 20, l => l === LABEL.clothes, 10, 12)
    expect(band).toMatchObject({ y: 10, h: 2, count: 8 })
    expect(pieceBounds(person(), 10, 20, l => l === LABEL.hair)).toBeNull()
  })

  it('reparte arriba, abajo y zapatos con la postura y sin ella', () => {
    const withPose = garmentBands(person(), 10, 20, { shoulderY: 4, hipY: 10, ankleY: 18 })
    expect(withPose.top[1]).toBeCloseTo(10.3)
    expect(withPose.bottom[0]).toBeCloseTo(10.3)
    expect(withPose.shoes[0]).toBeCloseTo(17.88)
    expect(withPose.shoes[1]).toBe(20)
    const noPose = garmentBands(person(), 10, 20, null)
    expect(noPose.top[0]).toBe(3)
    expect(noPose.bottom[1]).toBeCloseTo(3 + 16 * 0.9)
    // Postura sin sentido (cadera por encima de hombros): se ignora
    expect(garmentBands(person(), 10, 20, { shoulderY: 10, hipY: 5, ankleY: null })).toEqual(noPose)
  })

  it('corta donde cambia el color (camiseta negra y pantalón azul)', () => {
    const w = 10, h = 40
    const labels = new Uint8Array(w * h).fill(LABEL.clothes)
    const rgba = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      if (y >= 22) { rgba[i] = 40; rgba[i + 1] = 80; rgba[i + 2] = 160 } // azul
      rgba[i + 3] = 255
    }
    expect(colorSplit(rgba, labels, w, h, 10, 30)?.row).toBe(22)
    // Todo del mismo color: no hay corte claro
    expect(colorSplit(new Uint8ClampedArray(w * h * 4), labels, w, h, 10, 30)).toBeNull()
  })

  it('encuentra el hueco del tobillo entre pantalón y zapatos', () => {
    const w = 10, h = 20
    const labels = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) for (let x = 2; x < 8; x++) if (y < 14 || y >= 16) labels[y * w + x] = LABEL.clothes
    expect(gapRow(labels, w, h, 8, 20)).toBe(15)
    // Medias hasta el zapato: sin hueco
    const tights = new Uint8Array(w * h).fill(LABEL.clothes)
    expect(gapRow(tights, w, h, 8, 20)).toBeNull()
  })

  it('rellena huecos pequeños dentro de la prenda con el color de alrededor', () => {
    const w = 9, h = 9
    const mask = new Uint8Array(w * h)
    const rgba = new Uint8ClampedArray(w * h * 4)
    for (let y = 1; y < 8; y++) for (let x = 1; x < 8; x++) {
      const i = y * w + x
      mask[i] = 1; rgba[i * 4] = 200; rgba[i * 4 + 3] = 255
    }
    const hole = 4 * w + 4
    mask[hole] = 0; rgba[hole * 4] = 0
    expect(fillHoles(mask, rgba, w, h)).toBe(1)
    expect(mask[hole]).toBe(1)
    expect(rgba[hole * 4]).toBe(200)
    // El fondo que toca el borde no se toca
    expect(mask[0]).toBe(0)
  })
})

describe('cleanMask', () => {
  it('quita motas sueltas y, en los zapatos, lo que no llega al suelo', () => {
    const w = 20, h = 20
    const mask = new Uint8Array(w * h)
    // Bajo del pantalón (arriba) y dos zapatos (abajo), separados por el tobillo
    for (let y = 0; y < 5; y++) for (let x = 2; x < 18; x++) mask[y * w + x] = 1
    for (let y = 12; y < 20; y++) for (let x = 2; x < 8; x++) mask[y * w + x] = 1
    for (let y = 12; y < 20; y++) for (let x = 12; x < 18; x++) mask[y * w + x] = 1
    mask[8 * w + 10] = 1 // mota
    cleanMask(mask, w, h, true)
    expect(mask[2 * w + 5]).toBe(0) // el pantalón se va
    expect(mask[8 * w + 10]).toBe(0) // la mota se va
    expect(mask[15 * w + 4]).toBe(1) // los zapatos se quedan
    expect(mask[15 * w + 14]).toBe(1)
  })
})

describe('closeHoles', () => {
  it('rellena el centro «rasgado» de una prenda pero no el fondo', () => {
    const w = 12, h = 12
    const mask = new Uint8Array(w * h)
    for (let y = 2; y < 10; y++) for (let x = 2; x < 10; x++) mask[y * w + x] = 1
    for (let y = 4; y < 7; y++) for (let x = 4; x < 7; x++) mask[y * w + x] = 0 // hueco dentro
    expect(closeHoles(mask, w, h)).toBe(9)
    expect(mask[5 * w + 5]).toBe(1)
    expect(mask[0]).toBe(0)
  })
})
