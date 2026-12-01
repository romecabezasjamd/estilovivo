// «Modo revista»: convierte el look guardado en una imagen vertical (1080×1920, formato de historias) con el look
// dentro de una polaroid, su nombre con letra de revista y el color del tema. Todo se dibuja en el dispositivo.

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('img'))
    img.src = src
  })
}

/** Color del tema elegido (o el rosa de la marca). */
export function themeAccent(): string {
  if (typeof document === 'undefined') return '#ff4d94'
  const v = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim()
  return v || '#ff4d94'
}

/** Mezcla un color con blanco (0 = blanco, 1 = el color). Acepta #rgb, #rrggbb y rgb(). */
export function tint(color: string, amount: number): string {
  let r = 255, g = 77, b = 148
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  const rgb = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1]
    r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16)
  } else if (rgb) {
    r = +rgb[1]; g = +rgb[2]; b = +rgb[3]
  }
  const mix = (c: number) => Math.round(255 + (c - 255) * amount)
  return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`
}

export async function makeLookStory(lookUrl: string, name: string, date: string, accent = themeAccent()): Promise<Blob> {
  const W = 1080, H = 1920
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const ctx = c.getContext('2d')!
  ctx.fillStyle = tint(accent, 0.18)
  ctx.fillRect(0, 0, W, H)
  // Círculos suaves de fondo
  ctx.fillStyle = tint(accent, 0.32)
  ctx.beginPath(); ctx.arc(W * 0.9, H * 0.12, 260, 0, Math.PI * 2); ctx.fill()
  ctx.beginPath(); ctx.arc(W * 0.08, H * 0.88, 200, 0, Math.PI * 2); ctx.fill()

  try { await document.fonts?.load('italic 96px "Instrument Serif"') } catch { /* sin la fuente se usa Georgia */ }

  // Polaroid ligeramente girada
  const pw = 840, ph = 1180, px = (W - pw) / 2, py = 300
  ctx.save()
  ctx.translate(W / 2, py + ph / 2)
  ctx.rotate((-2.5 * Math.PI) / 180)
  ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = 50; ctx.shadowOffsetY = 18
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(-pw / 2, -ph / 2, pw, ph)
  ctx.shadowColor = 'transparent'
  const pad = 44, iw = pw - pad * 2, ih = ph - pad - 200
  ctx.fillStyle = '#f3f3f5'
  ctx.fillRect(-pw / 2 + pad, -ph / 2 + pad, iw, ih)
  const img = await loadImage(lookUrl)
  const s = Math.min(iw / img.naturalWidth, ih / img.naturalHeight)
  const dw = img.naturalWidth * s, dh = img.naturalHeight * s
  ctx.drawImage(img, -pw / 2 + pad + (iw - dw) / 2, -ph / 2 + pad + (ih - dh) / 2, dw, dh)
  ctx.fillStyle = '#1a1a1f'
  ctx.textAlign = 'center'
  ctx.font = 'italic 84px "Instrument Serif", Georgia, serif'
  ctx.fillText(fit(ctx, name, pw - 80), 0, ph / 2 - 92)
  ctx.font = '500 30px Poppins, system-ui, sans-serif'
  ctx.fillStyle = '#8a8a93'
  ctx.fillText(date, 0, ph / 2 - 40)
  ctx.restore()

  // Marca
  ctx.textAlign = 'center'
  ctx.fillStyle = '#1a1a1f'
  ctx.font = 'italic 64px "Instrument Serif", Georgia, serif'
  ctx.fillText('Estilo Vivo', W / 2, 190)
  ctx.font = '500 30px Poppins, system-ui, sans-serif'
  ctx.fillStyle = tint(accent, 1)
  ctx.fillText('MI LOOK', W / 2, 240)

  return new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error('blob'))), 'image/png'))
}

/** Acorta el texto con «…» para que quepa en [max] px. */
function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text
  let t = text
  while (t.length > 1 && ctx.measureText(t + '…').width > max) t = t.slice(0, -1)
  return t + '…'
}
