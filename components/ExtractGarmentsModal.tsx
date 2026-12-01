import React, { lazy, Suspense, useRef, useState } from 'react'
import { Brush, Check, ImagePlus, Loader2, Scissors, X } from 'lucide-react'
import type { Garment } from '../types'
import { PIECE_CATEGORY, type PieceKind } from '../src/utils/clothesRegions'
const GarmentRetouch = lazy(() => import('./GarmentRetouch'))

interface Piece {
  kind: PieceKind
  dataUrl: string
  editSource: string
  editCutout: string
  name: string
  type: string
  selected: boolean
}

interface Props {
  categories: { id: string; label: string }[]
  onAdd: (garment: Garment, file: File) => void
  onClose: () => void
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const [head, body] = dataUrl.split(',')
  const mime = head.match(/:(.*?);/)?.[1] || 'image/png'
  const bin = atob(body)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], filename, { type: mime })
}

const checker = {
  backgroundImage: 'linear-gradient(45deg,#eee 25%,transparent 25%),linear-gradient(-45deg,#eee 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#eee 75%),linear-gradient(-45deg,transparent 75%,#eee 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0',
}

/**
 * «Extraer prendas»: de una foto de cuerpo entero con la ropa puesta (selfie en el espejo, foto de modelo de una
 * tienda…) separa la parte de arriba, la de abajo y los zapatos, cada una sin fondo, para guardarlas en el armario.
 * Todo se calcula en el dispositivo; solo se suben las prendas que la persona decide guardar.
 */
const ExtractGarmentsModal: React.FC<Props> = ({ categories, onAdd, onClose }) => {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [photo, setPhoto] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pieces, setPieces] = useState<Piece[]>([])
  const [retouching, setRetouching] = useState<number | null>(null)

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { setError('Formato no válido. Usa JPEG, PNG o WebP.'); return }
    if (file.size > 15 * 1024 * 1024) { setError('La foto es demasiado grande (máximo 15 MB).'); return }
    const url = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(r.result as string)
      r.onerror = () => reject(new Error('read'))
      r.readAsDataURL(file)
    })
    setPhoto(url); setPieces([]); setError(null); setWorking(true)
    try {
      const { extractGarments } = await import('../src/utils/clothesSegmenter')
      const result = await extractGarments(url)
      if (result.reason === 'no-person') setError('No vemos a ninguna persona en la foto. Para una prenda suelta usa «Añadir prenda».')
      else if (result.reason === 'no-clothes' || result.pieces.length === 0) setError('No hemos encontrado ropa en la foto. Prueba con otra en la que se vea el cuerpo entero.')
      const label = (id: string) => categories.find(c => c.id === id)?.label || id
      setPieces(result.pieces.map(p => ({
        kind: p.kind, dataUrl: p.dataUrl, editSource: p.editSource, editCutout: p.editCutout, type: PIECE_CATEGORY[p.kind],
        name: p.kind === 'full' ? label('set') : p.label,
        selected: p.kind !== 'full',
      })))
    } catch (err) {
      console.warn('Extraer prendas', err)
      setError('No se pudo analizar la foto. Revisa tu conexión (la primera vez se descarga el recortador) y vuelve a probar.')
    } finally {
      setWorking(false)
    }
  }

  const update = (i: number, patch: Partial<Piece>) => setPieces(p => p.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const chosen = pieces.filter(p => p.selected && p.name.trim())

  const save = () => {
    chosen.forEach((p, i) => {
      const garment: Garment = {
        id: `g-${Date.now()}-${i}`, imageUrl: p.dataUrl, name: p.name.trim(), type: p.type,
        color: 'sin color', season: 'all', usageCount: 0, forSale: false,
      }
      onAdd(garment, dataUrlToFile(p.dataUrl, `prenda-${p.kind}-${Date.now()}.png`))
    })
    onClose()
  }

  const editing = retouching != null ? pieces[retouching] : null

  return (
    <>
    {editing && (
      <Suspense fallback={null}>
        <GarmentRetouch
          source={editing.editSource} cutout={editing.editCutout}
          onCancel={() => setRetouching(null)}
          onDone={({ cutout, tight }) => { update(retouching!, { editCutout: cutout, dataUrl: tight, selected: true }); setRetouching(null) }}
        />
      </Suspense>
    )}
    <div className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in" role="dialog" aria-modal="true" aria-label="Extraer prendas de una foto">
      <div className="bg-[var(--bg-card)] w-full max-w-md rounded-3xl shadow-2xl animate-pop-in flex flex-col max-h-[90vh]">
        <div className="flex justify-between items-center p-6 border-b border-[var(--border-light)] flex-shrink-0">
          <h2 className="text-xl font-bold text-[var(--text-primary)] flex items-center gap-2"><Scissors size={20} /> Extraer prendas</h2>
          <button onClick={onClose} aria-label="Cerrar"><X size={24} className="text-[var(--text-muted)]" /></button>
        </div>

        <div className="overflow-y-auto flex-1 p-6 space-y-4">
          <p className="text-sm text-[var(--text-secondary)]">
            Sube una foto de cuerpo entero con la ropa puesta (un selfie en el espejo o la foto de un conjunto que te has comprado)
            y separamos cada prenda. La foto se analiza en tu dispositivo: solo se guardan las prendas que elijas.
          </p>
          <p className="text-xs text-[var(--text-muted)] bg-[var(--bg-secondary,#f5f5f7)] rounded-xl p-3">
            Si usas la foto de una tienda, es solo para tu armario: esa foto pertenece a la tienda, así que no la publiques en la comunidad ni en la tienda.
          </p>

          <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={onFile} />
          <button
            type="button" disabled={working} onClick={() => inputRef.current?.click()}
            className="w-full h-12 rounded-full bg-primary text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <ImagePlus size={18} /> {photo ? 'Elegir otra foto' : 'Elegir foto'}
          </button>

          {working && (
            <div className="flex flex-col items-center gap-2 py-6 text-[var(--text-secondary)]" aria-live="polite">
              <Loader2 className="animate-spin" size={28} />
              <span className="text-sm font-medium">Separando las prendas…</span>
              <span className="text-xs text-[var(--text-muted)] text-center">La primera vez tarda un poco más porque se descarga el recortador.</span>
            </div>
          )}

          {error && <p className="text-sm text-red-500 font-medium text-center" role="alert">{error}</p>}

          {pieces.length > 0 && (
            <div className="space-y-3">
              <p className="text-sm font-bold text-[var(--text-primary)]">Elige las prendas que quieres guardar</p>
              {pieces.map((p, i) => (
                <div key={p.kind} className={`flex gap-3 p-3 rounded-2xl border ${p.selected ? 'border-primary' : 'border-[var(--border-light)]'}`}>
                  <button
                    type="button" onClick={() => update(i, { selected: !p.selected })}
                    aria-pressed={p.selected} aria-label={p.selected ? `Quitar ${p.name}` : `Elegir ${p.name}`}
                    className="relative w-24 h-28 rounded-xl overflow-hidden flex-shrink-0" style={checker}
                  >
                    <img src={p.dataUrl} alt={p.name} className="w-full h-full object-contain" />
                    <span className={`absolute top-1 right-1 w-6 h-6 rounded-full flex items-center justify-center ${p.selected ? 'bg-primary text-white' : 'bg-white/90 border border-gray-300'}`}>
                      {p.selected && <Check size={14} />}
                    </span>
                  </button>
                  <div className="flex-1 min-w-0 space-y-2">
                    <input
                      value={p.name} onChange={e => update(i, { name: e.target.value })} maxLength={60}
                      aria-label="Nombre de la prenda"
                      className="w-full px-3 py-2 rounded-xl bg-[var(--bg-secondary,#f5f5f7)] text-sm text-[var(--text-primary)] outline-none"
                    />
                    <select
                      value={p.type} onChange={e => update(i, { type: e.target.value })} aria-label="Tipo de prenda"
                      className="w-full px-3 py-2 rounded-xl bg-[var(--bg-secondary,#f5f5f7)] text-sm text-[var(--text-primary)] outline-none"
                    >
                      {categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                    <button
                      type="button" onClick={() => setRetouching(i)}
                      className="w-full py-2 rounded-xl border border-[var(--border-light)] text-xs font-bold text-[var(--text-primary)] flex items-center justify-center gap-1.5 hover:bg-[var(--bg-secondary,#f5f5f7)]"
                    >
                      <Brush size={14} /> Retocar
                    </button>
                  </div>
                </div>
              ))}
              <p className="text-xs text-[var(--text-muted)]">¿Falta algún trozo o sobra algo? Pulsa «Retocar». Lo que queda tapado del todo (por ejemplo, la camiseta bajo una chaqueta) no se puede recuperar.</p>
            </div>
          )}
        </div>

        <div className="p-6 border-t border-[var(--border-light)] flex-shrink-0">
          <button
            type="button" onClick={save} disabled={chosen.length === 0 || working}
            className="w-full h-12 rounded-full bg-[var(--ink,#0B0B0F)] text-white font-bold disabled:opacity-40"
          >
            {chosen.length === 0 ? 'Guardar prendas' : `Guardar ${chosen.length} ${chosen.length === 1 ? 'prenda' : 'prendas'}`}
          </button>
        </div>
      </div>
    </div>
    </>
  )
}

export default ExtractGarmentsModal
