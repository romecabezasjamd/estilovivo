// Utilidades pequeñas de lienzo compartidas por el recorte de ropa y el editor «Retocar prenda».

/** Recorta un lienzo con transparencia a lo que se ve (con un margen de 2 px). Null si está vacío. */
export function cropToContent(c: HTMLCanvasElement): string | null {
  const ctx = c.getContext('2d')!
  const d = ctx.getImageData(0, 0, c.width, c.height).data
  let minX = c.width, minY = c.height, maxX = -1, maxY = -1
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    if (d[(y * c.width + x) * 4 + 3] > 20) {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return null
  const x0 = Math.max(0, minX - 2), y0 = Math.max(0, minY - 2)
  const cw = Math.min(c.width - x0, maxX - minX + 5), ch = Math.min(c.height - y0, maxY - minY + 5)
  const t = document.createElement('canvas')
  t.width = cw; t.height = ch
  t.getContext('2d')!.drawImage(c, x0, y0, cw, ch, 0, 0, cw, ch)
  return t.toDataURL('image/png')
}
