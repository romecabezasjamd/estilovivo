import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Eraser, Eye, EyeOff, Paintbrush, Undo2, X } from 'lucide-react'
import { cropToContent } from '../src/utils/canvasCrop'

interface Props {
  /** Foto original de la zona (sin recortar). */
  source: string
  /** La prenda sin fondo, del mismo tamaño que [source]. */
  cutout: string
  /** [cutout]: la zona entera retocada (para volver a retocar); [tight]: la prenda recortada a su tamaño. */
  onDone: (result: { cutout: string; tight: string }) => void
  onCancel: () => void
}

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('img'))
    img.src = src
  })
}

const checker: React.CSSProperties = {
  backgroundImage: 'linear-gradient(45deg,#e5e5e5 25%,transparent 25%),linear-gradient(-45deg,#e5e5e5 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#e5e5e5 75%),linear-gradient(-45deg,transparent 75%,#e5e5e5 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0',
  backgroundColor: '#fff',
}

/**
 * «Retocar prenda»: dos pinceles sencillos sobre el recorte automático.
 * «Recuperar» devuelve trozos de la foto original que se quedaron fuera; «Borrar» quita lo que sobra.
 * La foto original se ve en transparente debajo para saber por dónde pintar.
 */
const GarmentRetouch: React.FC<Props> = ({ source, cutout, onDone, onCancel }) => {
  const viewRef = useRef<HTMLCanvasElement>(null)
  const baseRef = useRef<HTMLCanvasElement | null>(null) // foto + relleno de huecos del recorte
  const maskRef = useRef<HTMLCanvasElement | null>(null) // qué se ve (blanco = prenda)
  const sourceRef = useRef<HTMLImageElement | null>(null)
  const history = useRef<ImageData[]>([])
  const last = useRef<{ x: number; y: number } | null>(null)
  const drawing = useRef(false)
  const [mode, setMode] = useState<'restore' | 'erase'>('restore')
  const [size, setSize] = useState(28)
  const [ghost, setGhost] = useState(true)
  const [ready, setReady] = useState(false)
  const [canUndo, setCanUndo] = useState(false)

  const render = useCallback(() => {
    const view = viewRef.current, base = baseRef.current, mask = maskRef.current, src = sourceRef.current
    if (!view || !base || !mask || !src) return
    const ctx = view.getContext('2d')!
    ctx.clearRect(0, 0, view.width, view.height)
    if (ghost) { ctx.globalAlpha = 0.28; ctx.drawImage(src, 0, 0); ctx.globalAlpha = 1 }
    const tmp = document.createElement('canvas')
    tmp.width = view.width; tmp.height = view.height
    const t = tmp.getContext('2d')!
    t.drawImage(base, 0, 0)
    t.globalCompositeOperation = 'destination-in'
    t.drawImage(mask, 0, 0)
    ctx.drawImage(tmp, 0, 0)
  }, [ghost])

  useEffect(() => {
    let alive = true
    Promise.all([load(source), load(cutout)]).then(([src, cut]) => {
      if (!alive) return
      const w = src.naturalWidth, h = src.naturalHeight
      sourceRef.current = src
      const base = document.createElement('canvas')
      base.width = w; base.height = h
      const b = base.getContext('2d')!
      b.drawImage(src, 0, 0)
      b.drawImage(cut, 0, 0, w, h) // los huecos rellenados del recorte quedan por encima de la foto
      baseRef.current = base
      const mask = document.createElement('canvas')
      mask.width = w; mask.height = h
      mask.getContext('2d', { willReadFrequently: true })!.drawImage(cut, 0, 0, w, h)
      maskRef.current = mask
      const view = viewRef.current!
      view.width = w; view.height = h
      setReady(true)
    }).catch(() => onCancel())
    return () => { alive = false }
  }, [source, cutout, onCancel])

  useEffect(() => { if (ready) render() }, [ready, render])

  const toImage = (e: React.PointerEvent) => {
    const view = viewRef.current!
    const r = view.getBoundingClientRect()
    return { x: ((e.clientX - r.left) * view.width) / r.width, y: ((e.clientY - r.top) * view.height) / r.height }
  }
  /** Tamaño del pincel en píxeles de la imagen (el de la barra es en píxeles de pantalla). */
  const brush = () => {
    const view = viewRef.current!
    return (size * view.width) / Math.max(1, view.getBoundingClientRect().width)
  }

  const dab = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const ctx = maskRef.current!.getContext('2d')!
    ctx.globalCompositeOperation = mode === 'restore' ? 'source-over' : 'destination-out'
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = brush()
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    ctx.stroke()
    render()
  }

  const onDown = (e: React.PointerEvent) => {
    if (!ready) return
    e.preventDefault()
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    const mask = maskRef.current!
    history.current.push(mask.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, mask.width, mask.height))
    if (history.current.length > 20) history.current.shift()
    setCanUndo(true)
    drawing.current = true
    const p = toImage(e)
    last.current = p
    dab(p, p)
  }
  const onMove = (e: React.PointerEvent) => {
    if (!drawing.current || !last.current) return
    const p = toImage(e)
    dab(last.current, p)
    last.current = p
  }
  const onUp = () => { drawing.current = false; last.current = null }

  const undo = () => {
    const prev = history.current.pop()
    if (!prev) return
    maskRef.current!.getContext('2d')!.putImageData(prev, 0, 0)
    setCanUndo(history.current.length > 0)
    render()
  }

  const finish = () => {
    const base = baseRef.current!, mask = maskRef.current!
    const out = document.createElement('canvas')
    out.width = base.width; out.height = base.height
    const o = out.getContext('2d')!
    o.drawImage(base, 0, 0)
    o.globalCompositeOperation = 'destination-in'
    o.drawImage(mask, 0, 0)
    const tight = cropToContent(out)
    if (!tight) { onCancel(); return }
    onDone({ cutout: out.toDataURL('image/png'), tight })
  }

  return (
    <div className="fixed inset-0 z-[300] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 animate-fade-in" role="dialog" aria-modal="true" aria-label="Retocar prenda">
      <div className="bg-[var(--bg-card)] w-full max-w-md rounded-3xl shadow-2xl flex flex-col max-h-[95vh] overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-light)]">
          <h3 className="text-lg font-bold text-[var(--text-primary)]">Retocar prenda</h3>
          <button onClick={onCancel} aria-label="Cerrar sin guardar" className="w-9 h-9 rounded-full bg-[var(--bg-secondary,#f2f2f5)] flex items-center justify-center"><X size={18} /></button>
        </div>

        <div className="flex-1 min-h-0 p-3 flex items-center justify-center" style={checker}>
          <canvas
            ref={viewRef}
            className="max-w-full max-h-[52vh] touch-none cursor-crosshair"
            style={{ display: ready ? 'block' : 'none' }}
            onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onPointerLeave={onUp}
          />
          {!ready && <span className="text-sm text-[var(--text-muted)]">Cargando…</span>}
        </div>

        <div className="p-4 space-y-3 border-t border-[var(--border-light)]">
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => setMode('restore')} aria-pressed={mode === 'restore'}
              className={`h-12 rounded-2xl font-bold flex items-center justify-center gap-2 border-2 transition ${mode === 'restore' ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-transparent bg-[var(--bg-secondary,#f2f2f5)] text-[var(--text-secondary)]'}`}
            >
              <Paintbrush size={18} /> Recuperar
            </button>
            <button
              onClick={() => setMode('erase')} aria-pressed={mode === 'erase'}
              className={`h-12 rounded-2xl font-bold flex items-center justify-center gap-2 border-2 transition ${mode === 'erase' ? 'border-red-500 bg-red-50 text-red-600' : 'border-transparent bg-[var(--bg-secondary,#f2f2f5)] text-[var(--text-secondary)]'}`}
            >
              <Eraser size={18} /> Borrar
            </button>
          </div>
          <p className="text-xs text-center text-[var(--text-muted)]">
            {mode === 'restore' ? 'Pinta encima de los trozos de la prenda que faltan.' : 'Pinta encima de lo que sobra.'}
          </p>
          <label className="flex items-center gap-3 text-xs text-[var(--text-secondary)]">
            Pincel
            <input type="range" min={8} max={70} value={size} onChange={e => setSize(Number(e.target.value))} className="flex-1 accent-primary" aria-label="Tamaño del pincel" />
            <span className="rounded-full bg-[var(--text-primary)] opacity-60" style={{ width: Math.max(6, size / 2.5), height: Math.max(6, size / 2.5) }} />
          </label>
          <div className="flex gap-2">
            <button onClick={undo} disabled={!canUndo} className="h-11 px-4 rounded-full bg-[var(--bg-secondary,#f2f2f5)] text-sm font-semibold flex items-center gap-1.5 disabled:opacity-40">
              <Undo2 size={16} /> Deshacer
            </button>
            <button onClick={() => setGhost(g => !g)} aria-pressed={ghost} className="h-11 px-4 rounded-full bg-[var(--bg-secondary,#f2f2f5)] text-sm font-semibold flex items-center gap-1.5">
              {ghost ? <EyeOff size={16} /> : <Eye size={16} />} {ghost ? 'Ocultar foto' : 'Ver foto'}
            </button>
            <button onClick={finish} disabled={!ready} className="flex-1 h-11 rounded-full bg-primary text-white text-sm font-bold flex items-center justify-center gap-1.5 disabled:opacity-40">
              <Check size={16} /> Listo
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default GarmentRetouch
