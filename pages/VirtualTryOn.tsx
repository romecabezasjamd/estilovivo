import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { X, Camera, Image, RotateCcw, Save, ChevronUp, ChevronDown, SlidersHorizontal, Undo2, Redo2, Moon, Sun, ZoomIn, ZoomOut, Columns, Lock, Unlock, Download, Layers, Eye, EyeOff, GripVertical, Shirt, Hand, Plus, ArrowLeft, Share2, FlipHorizontal2, FlipVertical2, Trash2, Copy, Link2, Star, Brush, Check } from 'lucide-react'
import type { Garment } from '../types'
import { removeBg, exportCanvas, prepareRetouch, setCut, type GarmentTransform, type ExportResolution } from '../src/utils/tryOnEngine'
const GarmentRetouch = React.lazy(() => import('../components/GarmentRetouch'))
import { detectBodyPose, smartAutoPlace, type BodyPose } from '../src/utils/poseDetection'
import { pickPhoto, type CameraSource } from '../src/utils/cameraPhoto'
import { successImpact, errorImpact } from '../src/utils/haptic'
import { requestReview } from '../src/utils/review'
import PoseGuide from '../components/PoseGuide'
import ConfettiOverlay from '../components/ConfettiOverlay'
import { makeLookStory, themeAccent } from '../src/utils/lookStory'
import { GARMENT_CATEGORIES, categoryOf } from '../src/utils/garmentCategories'
import OutfitIdeasModal from '../components/OutfitIdeasModal'
import { api } from '../services/api'
import { saveBodyPhoto, loadBodyPhoto, clearBodyPhoto, loadBodyPhotos, removeBodyPhoto } from '../src/utils/syncStore'

interface Props { garments: Garment[]; onClose: () => void; user?: any }

interface Layer {
  id: string; garment: Garment; url: string
  x: number; y: number; w: number; h: number
  rotation: number; opacity: number
  flipX: boolean; flipY: boolean
  locked: boolean
}

// Las mismas categorías que el armario
const CATS = [{ k: 'all', l: 'Todo' }, ...GARMENT_CATEGORIES.map(c => ({ k: c.id, l: c.label }))]

const OCCASIONS = [
  { k: 'casual', l: 'Casual', icon: '👟' },
  { k: 'formal', l: 'Formal', icon: '👔' },
  { k: 'sport', l: 'Deporte', icon: '⚽' },
  { k: 'party', l: 'Fiesta', icon: '🎉' },
]

function matchOccasion(g: Garment, occ: string): boolean {
  if (occ === 'all') return true
  const t = g.type.toLowerCase()
  const rules: Record<string, RegExp> = {
    casual: /top|camis|blusa|shirt|polo|bottom|pantal|falda|short|jean|shoe|zapat|sandal/,
    formal: /dress|vestido|outer|chaqueta|saco|jacket|shirt|blusa|top/,
    sport: /top|camis|polo|bottom|short|jean|shoe|zapat|deport/,
    party: /dress|vestido|enterizo|top|blusa|shoe|zapat|acc/,
  }
  return rules[occ] ? rules[occ].test(t) : true
}

const RES_OPTIONS: { k: ExportResolution; l: string; desc: string }[] = [
  { k: 'full', l: 'Original', desc: 'Tamaño original' },
]

function matchG(g: Garment, c: string) {
  return c === 'all' || categoryOf(g.type) === c
}

function autoPos(pose: BodyPose | null, type: string, pw: number, ph: number): { x: number; y: number; w: number; h: number } {
  const t = type.toLowerCase()
  if (pose) {
    const s = smartAutoPlace(pose, type, pw, ph)
    return { x: s.x, y: s.y, w: s.width, h: s.height }
  }
  const r = { x: 0, y: 0, w: 0, h: 0 }
  if (/dress|vestido|enterizo/.test(t)) { r.w = pw * 0.55; r.h = ph * 0.48; r.x = (pw - r.w) / 2; r.y = ph * 0.14 }
  else if (/bottom|pantal|falda|short|jean|trouser/.test(t)) { r.w = pw * 0.42; r.h = ph * 0.28; r.x = (pw - r.w) / 2; r.y = ph * 0.44 }
  else if (/outer|chaqueta|abrigo|saco|jacket|coat/.test(t)) { r.w = pw * 0.6; r.h = ph * 0.36; r.x = (pw - r.w) / 2; r.y = ph * 0.12 }
  else if (/shoe|zapat|bota|sandal|boot/.test(t)) { r.w = pw * 0.2; r.h = ph * 0.08; r.x = (pw - r.w) / 2; r.y = ph * 0.9 }
  else if (/accesorio|sombrero|gorra|bolso|gafas|collar/.test(t)) { r.w = pw * 0.25; r.h = ph * 0.15; r.x = (pw - r.w) / 2; r.y = ph * 0.01 }
  else { r.w = pw * 0.48; r.h = ph * 0.3; r.x = (pw - r.w) / 2; r.y = ph * 0.14 }
  return r
}

/** Proporción alto/ancho de una imagen (1 si no se puede leer a tiempo). */
function imageAspect(url: string): Promise<number> {
  return new Promise(res => {
    const img = new window.Image()
    const t = setTimeout(() => res(1), 4000)
    img.onload = () => { clearTimeout(t); res(img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 1) }
    img.onerror = () => { clearTimeout(t); res(1) }
    img.src = url
  })
}

/**
 * Ajusta la caja a la forma real de la foto (sin deformarla). Las prendas de arriba se dimensionan como en la app:
 * la distancia entre hombros es menor que el cuerpo y las fotos incluyen las mangas, así que el ancho parte de
 * 1,75 × hombros y se asegura que cubra del cuello a la cadera (antes una foto ancha y baja quedaba pequeña o estirada).
 */
function fitToImage(pose: BodyPose | null, type: string, box: { x: number; y: number; w: number; h: number }, aspect: number, pw: number, ph: number) {
  const a = Math.min(6, Math.max(0.1, aspect || 1))
  const t = type.toLowerCase()
  const trunk = !/dress|vestido|enterizo|bottom|pantal|falda|short|jean|trouser|shoe|zapat|bota|sandal|boot|accesorio|sombrero|gorra|bolso|gafas|collar/.test(t)
  let r: { x: number; y: number; w: number; h: number }
  if (pose && trunk) {
    const outer = /outer|chaqueta|abrigo|saco|jacket|coat/.test(t)
    const sw = pose.shoulderWidth, tl = pose.torsoHeight
    let w = Math.min(Math.max(sw * (outer ? 1.9 : 1.75), (tl * (outer ? 1.25 : 1.05)) / a), sw * (outer ? 3 : 2.8))
    if (w * a > tl * (outer ? 1.8 : 1.45)) w = (tl * (outer ? 1.8 : 1.45)) / a
    const h = w * a
    r = { x: pose.shoulderCenter.x - w / 2, y: pose.shoulderCenter.y - tl * (outer ? 0.12 : 0.1), w, h }
  } else {
    // Resto: la foto entera dentro de la caja calculada, centrada y pegada arriba
    let w = box.w, h = w * a
    if (h > box.h) { h = box.h; w = h / a }
    r = { x: box.x + (box.w - w) / 2, y: box.y, w, h }
  }
  r.x = Math.max(0, Math.min(r.x, pw - r.w))
  r.y = Math.max(0, Math.min(r.y, ph - r.h))
  return r
}

const MAX_HISTORY = 50

interface SelectionHandlesProps {
  layer: Layer; bodyDim: { w: number; h: number }; containerW: number
  onHandleDown: (e: React.MouseEvent, handle: string) => void
  onHandleTouch: (e: React.TouchEvent, handle: string) => void
}

const SelectionHandles = React.memo(({ layer, bodyDim, containerW, onHandleDown, onHandleTouch }: SelectionHandlesProps) => {
  const l = layer
  const rs = containerW / bodyDim.w
  const halfW = l.w * rs / 2, halfH = l.h * rs / 2
  const rotLen = Math.min(30, halfH * 0.5)
  const pct = (v: number, base: number) => `${(v / (base || 1)) * 100}%`
  const corners = [
    { h: 'tl', x: -halfW, y: -halfH },
    { h: 'tr', x: halfW, y: -halfH },
    { h: 'bl', x: -halfW, y: halfH },
    { h: 'br', x: halfW, y: halfH },
  ]
  const edges = [
    { h: 'et', x: 0, y: -halfH, cursor: 'ns-resize' },
    { h: 'eb', x: 0, y: halfH, cursor: 'ns-resize' },
    { h: 'el', x: -halfW, y: 0, cursor: 'ew-resize' },
    { h: 'er', x: halfW, y: 0, cursor: 'ew-resize' },
  ]
  return (
    <div className="absolute pointer-events-none" style={{
      left: pct(l.x + l.w / 2, bodyDim.w), top: pct(l.y + l.h / 2, bodyDim.h),
      width: 0, height: 0, transform: `rotate(${l.rotation}deg)`, zIndex: 60,
    }}>
      <div className="absolute" style={{
        left: -halfW, top: -halfH, width: l.w * rs, height: l.h * rs,
        border: '2px solid rgba(255,255,255,0.9)', boxShadow: '0 0 0 1px rgba(255,77,148,0.5)', borderRadius: '2px',
      }} />
      {corners.map(c => (
        <div key={c.h} data-handle={c.h}
          onMouseDown={e => onHandleDown(e, c.h)}
          onTouchStart={e => onHandleTouch(e, c.h)}
          className="absolute pointer-events-auto"
          style={{
            left: c.x - 12, top: c.y - 12, width: 24, height: 24,
            borderRadius: '2px', backgroundColor: 'white',
            border: '2px solid var(--color-primary, #111114)',
            cursor: c.h === 'tl' || c.h === 'br' ? 'nwse-resize' : 'nesw-resize', zIndex: 70,
          }}
        />
      ))}
      {edges.map(e => (
        <div key={e.h} data-handle={e.h}
          onMouseDown={ev => onHandleDown(ev, e.h)}
          onTouchStart={ev => onHandleTouch(ev, e.h)}
          className="absolute pointer-events-auto"
          style={{
            left: e.x - 10, top: e.y - 10, width: 20, height: 20,
            borderRadius: '50%', backgroundColor: 'white',
            border: '2px solid var(--color-primary, #111114)', cursor: e.cursor, zIndex: 70,
          }}
        />
      ))}
      <div className="absolute" style={{ left: -1, top: -halfH - rotLen, width: 2, height: rotLen, backgroundColor: 'var(--color-primary, #111114)', opacity: 0.7 }} />
      <div data-handle="rotate"
        onMouseDown={e => onHandleDown(e, 'rotate')}
        onTouchStart={e => onHandleTouch(e, 'rotate')}
        className="absolute pointer-events-auto"
        style={{
          left: -8, top: -halfH - rotLen - 8, width: 16, height: 16,
          borderRadius: '50%', backgroundColor: 'white',
          border: '2px solid var(--color-primary, #111114)', cursor: 'grab', zIndex: 70,
        }}
      />
    </div>
  )
})

// ── Piezas del probador: botones grandes con dibujo y nombre, para que se entienda todo de un vistazo ──
const RoundIcon = ({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) => (
  <button onClick={e => { e.stopPropagation(); onClick() }} disabled={disabled} aria-label={label} title={label}
    className="w-11 h-11 rounded-full flex items-center justify-center shadow-md disabled:opacity-30"
    style={{ backgroundColor: 'rgba(255,255,255,0.92)', color: '#111' }}>{children}</button>
)

const MiniTool = ({ label, onClick, on, danger, children }: { label: string; onClick: () => void; on?: boolean; danger?: boolean; children: React.ReactNode }) => (
  <button onClick={onClick} aria-label={label} aria-pressed={on}
    className="w-14 flex flex-col items-center gap-0.5 py-1 rounded-xl"
    style={{ color: danger ? '#ef4444' : on ? 'var(--color-primary, #111114)' : 'var(--text-primary)' }}>
    {children}<span className="text-[10px] font-semibold">{label}</span>
  </button>
)

const BarButton = ({ label, onClick, on, primary, disabled, children }: { label: string; onClick: () => void; on?: boolean; primary?: boolean; disabled?: boolean; children: React.ReactNode }) => (
  <button onClick={onClick} disabled={disabled}
    className="h-16 rounded-2xl flex flex-col items-center justify-center gap-1 text-xs font-bold disabled:opacity-40 active:scale-95 transition-transform"
    style={primary
      ? { backgroundColor: 'var(--color-primary, #111114)', color: 'white' }
      : { backgroundColor: on ? 'var(--text-primary)' : 'var(--bg-secondary, #f2f2f5)', color: on ? 'var(--bg-card)' : 'var(--text-primary)', border: '1px solid var(--border-light)' }}>
    {children}{label}
  </button>
)

const Sheet = ({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) => (
  <div className="absolute inset-0 z-[210] flex flex-col justify-end" style={{ backgroundColor: 'rgba(0,0,0,0.35)' }} onClick={onClose}>
    <div className="max-h-[78%] flex flex-col rounded-t-3xl shadow-2xl animate-slide-up" style={{ backgroundColor: 'var(--bg-card)' }} onClick={e => e.stopPropagation()} role="dialog" aria-label={title}>
      <div className="flex items-center justify-between px-5 pt-4 pb-2 shrink-0">
        <span className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>{title}</span>
        <button onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full flex items-center justify-center" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)' }}><X size={18} /></button>
      </div>
      <div className="overflow-y-auto px-5 pb-6 space-y-5">{children}</div>
    </div>
  </div>
)

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div>
    {title && <p className="text-[11px] font-bold uppercase tracking-wide mb-2" style={{ color: 'var(--text-muted)' }}>{title}</p>}
    <div className="grid grid-cols-3 gap-2">{children}</div>
  </div>
)

const Tile = ({ label, onClick, on, disabled, children }: { label: string; onClick: () => void; on?: boolean; disabled?: boolean; children: React.ReactNode }) => (
  <button onClick={onClick} disabled={disabled} aria-pressed={on}
    className="min-h-[72px] rounded-2xl flex flex-col items-center justify-center gap-1.5 px-1 text-[11px] font-semibold text-center leading-tight disabled:opacity-30 active:scale-95 transition-transform"
    style={{ backgroundColor: on ? 'var(--color-primary, #111114)' : 'var(--bg-secondary, #f2f2f5)', color: on ? 'white' : 'var(--text-primary)' }}>
    {children}{label}
  </button>
)

interface LayersPanelProps {
  layers: Layer[]; active: number; isMobile: boolean
  showLayers: boolean; onToggleLayers: () => void
  onSelect: (idx: number) => void
  onToggleLock: (idx: number) => void
  onDelete: (idx: number) => void
  onMoveUp?: () => void; onMoveDown?: () => void
}

const LayersPanel = React.memo(({ layers, active, isMobile, showLayers, onToggleLayers, onSelect, onToggleLock, onDelete, onMoveUp, onMoveDown }: LayersPanelProps) => {
  const sz = isMobile ? 32 : 24
  return (
    <>
      <button onClick={onToggleLayers} className="w-full flex items-center justify-between py-2 px-3 rounded-xl" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', border: '1px solid var(--border-light)' }}>
        <div className="flex items-center gap-2">
          <Layers size={isMobile ? 13 : 11} style={{ color: 'var(--text-secondary)' }} />
          <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Capas ({layers.length})</span>
        </div>
        <ChevronUp size={isMobile ? 12 : 10} style={{ color: 'var(--text-secondary)', transform: showLayers ? 'rotate(0)' : 'rotate(180deg)', transition: 'transform 0.2s' }} />
      </button>
      {showLayers && (
        <div className="max-h-40 overflow-y-auto space-y-1">
          {[...layers].reverse().map((l, ri) => {
            const idx = layers.length - 1 - ri
            return (
              <div key={l.id} onClick={() => onSelect(idx)}
                className="flex items-center gap-2 px-3 py-2 rounded-xl cursor-pointer"
                style={{ backgroundColor: idx === active ? 'rgba(255,77,148,0.1)' : 'transparent', border: idx === active ? '1px solid rgba(255,77,148,0.3)' : '1px solid transparent' }}>
                {isMobile ? <img alt="Prenda" src={l.url} className="w-8 h-8 rounded-lg object-cover" style={{ border: '1px solid var(--border-light)' }} /> : <GripVertical size={10} style={{ color: 'var(--text-muted)', cursor: 'grab' }} />}
                {!isMobile && <img alt="Prenda" src={l.url} className="w-6 h-6 rounded object-cover" style={{ border: '1px solid var(--border-light)' }} />}
                <div className="flex-1 min-w-0">
                  <p className="text-[10px] font-medium truncate" style={{ color: 'var(--text-primary)' }}>{l.garment.name}</p>
                </div>
                <div className="flex gap-1">
                  {isMobile && onMoveUp && onMoveDown && (
                    <>
                      {idx > 0 && <button onClick={e => { e.stopPropagation(); onMoveDown() }} className="p-1"><ChevronDown size={10} style={{ color: 'var(--text-muted)' }} /></button>}
                      {idx < layers.length - 1 && <button onClick={e => { e.stopPropagation(); onMoveUp() }} className="p-1"><ChevronUp size={10} style={{ color: 'var(--text-muted)' }} /></button>}
                    </>
                  )}
                  <button onClick={e => { e.stopPropagation(); onToggleLock(idx) }} className="p-1">
                    {l.locked ? <Lock size={isMobile ? 10 : 8} style={{ color: 'var(--color-primary, #111114)' }} /> : <Unlock size={isMobile ? 10 : 8} style={{ color: 'var(--text-muted)' }} />}
                  </button>
                  <button onClick={e => { e.stopPropagation(); onDelete(idx) }} className="p-1">
                    <X size={isMobile ? 10 : 8} style={{ color: 'var(--text-muted)' }} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
})

export default function VirtualTryOn({ garments, onClose, user }: Props) {
  const [step, setStep] = useState<'guide' | 'photo' | 'select' | 'tryon' | 'saving' | 'saved'>('guide')
  const [bodyUrl, setBodyUrl] = useState<string | null>(null)
  const [bodyDim, setBodyDim] = useState<{ w: number; h: number } | null>(null)
  const [layers, setLayers] = useState<Layer[]>([])
  const [active, setActive] = useState(-1)
  const [error, setError] = useState<string | null>(null)
  const [containerSize, setContainerSize] = useState<{ w: number; h: number }>({ w: 300, h: 400 })
  const [filter, setFilter] = useState('all')
  const [occasion, setOccasion] = useState('all')
  const [selIds, setSelIds] = useState<Set<string>>(new Set())
  // "Tengo esto, dame ideas": combinaciones con el resto del armario para la prenda elegida
  const [ideasFor, setIdeasFor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [bodyPose, setBodyPose] = useState<BodyPose | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [mirror, setMirror] = useState(false)
  const [compareMode, setCompareMode] = useState(false)
  const [comparePos, setComparePos] = useState(50)
  const [exportRes, setExportRes] = useState<ExportResolution>('full')
  const [darkBg, setDarkBg] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [savedLook, setSavedLook] = useState<{ layers: Layer[]; bodyUrl: string } | null>(null)
  const [compareView, setCompareView] = useState(false)
  const [lookName, setLookName] = useState('')
  const [showNameInput, setShowNameInput] = useState(false)
  const [showControls, setShowControls] = useState(false)
  const [isMobile, setIsMobile] = useState(false)
  const [showLayers, setShowLayers] = useState(false)

  const containerRef = useRef<HTMLDivElement>(null)
  const layersRef = useRef<Layer[]>([])
  const garmentEls = useRef<Record<number, HTMLImageElement>>({})
  const activeRef = useRef(-1)

  const [history, setHistory] = useState<Layer[][]>([[]])
  const [histIdx, setHistIdx] = useState(0)
  const historyRef = useRef<Layer[][]>([[]])
  const histIdxRef = useRef(0)

  const [photoList, setPhotoList] = useState<string[]>([])

  const [looks, setLooks] = useState<Array<{ id: string; name: string; thumbnail: string; layers: Layer[]; rating?: number; occasion?: string }>>([])
  const [showPresets, setShowPresets] = useState(false)
  const [savingRating, setSavingRating] = useState(0)
  const [editingLookId, setEditingLookId] = useState<string | null>(null)
  const [editingLookName, setEditingLookName] = useState('')
  const [showShareOptions, setShowShareOptions] = useState(false)
  const [longPressId, setLongPressId] = useState<string | null>(null)
  const [longPressTimer, setLongPressTimer] = useState<ReturnType<typeof setTimeout> | null>(null)
  const [previewLook, setPreviewLook] = useState<typeof looks[0] | null>(null)
  const [saveOccasion, setSaveOccasion] = useState<string>('')
  const [filterOccasion, setFilterOccasion] = useState<string>('')
  const [toast, setToast] = useState<string | null>(null)
  const [hintSeen, setHintSeen] = useState(false)
  // Modo revista: el look guardado como polaroid
  const [savedImage, setSavedImage] = useState<string | null>(null)
  const [savedName, setSavedName] = useState('')
  const [confetti, setConfetti] = useState(false)
  const [swingId, setSwingId] = useState<string | null>(null)
  // Perchero: filtro por categoría y prenda que se está poniendo
  const [rackFilter, setRackFilter] = useState('all')
  // Perchero deslizante: las prendas se inclinan según la velocidad al pasarlas y se balancean al parar
  const rackLast = useRef({ x: 0, t: 0 })
  const rackTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rackDrag = useRef<{ x: number; left: number; moved: boolean } | null>(null)
  const onRackScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    const now = performance.now()
    const dx = el.scrollLeft - rackLast.current.x
    const dt = Math.max(16, now - rackLast.current.t)
    rackLast.current = { x: el.scrollLeft, t: now }
    const tilt = Math.max(-14, Math.min(14, (-dx / dt) * 7))
    el.style.setProperty('--tilt', tilt.toFixed(1) + 'deg')
    if (rackTimer.current) clearTimeout(rackTimer.current)
    rackTimer.current = setTimeout(() => el.style.setProperty('--tilt', '0deg'), 110)
  }
  // Con ratón también se puede arrastrar el perchero
  const onRackDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return
    rackDrag.current = { x: e.clientX, left: e.currentTarget.scrollLeft, moved: false }
  }
  const onRackMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = rackDrag.current
    if (!d) return
    const dx = e.clientX - d.x
    if (Math.abs(dx) > 5) { d.moved = true; e.currentTarget.style.scrollSnapType = 'none' }
    if (d.moved) e.currentTarget.scrollLeft = d.left - dx
  }
  const onRackUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!rackDrag.current) return
    e.currentTarget.style.scrollSnapType = ''
    setTimeout(() => { rackDrag.current = null }, 0)
  }
  const [wearingId, setWearingId] = useState<string | null>(null)
  const [retouch, setRetouch] = useState<{ idx: number; source: string; cutout: string } | null>(null)
  const [preparingRetouch, setPreparingRetouch] = useState(false)

  layersRef.current = layers
  activeRef.current = active
  historyRef.current = history
  histIdxRef.current = histIdx

  const filtered = useMemo(() => garments.filter(g => !g.isWashing && matchG(g, filter) && matchOccasion(g, occasion)), [garments, filter, occasion])

  const pushHistory = useCallback((next: Layer[]) => {
    const h = historyRef.current.slice(0, histIdxRef.current + 1)
    h.push(next.map(l => ({ ...l })))
    if (h.length > MAX_HISTORY) h.shift()
    historyRef.current = h
    setHistory(h)
    setHistIdx(h.length - 1)
    histIdxRef.current = h.length - 1
  }, [])

  const undo = useCallback(() => {
    const idx = histIdxRef.current
    if (idx <= 0) return
    const prev = historyRef.current[idx - 1]
    setLayers(prev.map(l => ({ ...l })))
    layersRef.current = prev
    setHistIdx(idx - 1)
    histIdxRef.current = idx - 1
  }, [])

  const redo = useCallback(() => {
    const idx = histIdxRef.current
    if (idx >= historyRef.current.length - 1) return
    const next = historyRef.current[idx + 1]
    setLayers(next.map(l => ({ ...l })))
    layersRef.current = next
    setHistIdx(idx + 1)
    histIdxRef.current = idx + 1
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'Z' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); redo() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])

  useEffect(() => {
    loadBodyPhoto().then(saved => {
      if (saved) { setBodyUrl(saved); setStep('select') }
      else if (user?.fullBodyAvatar) {
        setBodyUrl(user.fullBodyAvatar)
        saveBodyPhoto(user.fullBodyAvatar)
        setStep('select')
      }
    })
    loadBodyPhotos().then(setPhotoList)
  }, [])

  useEffect(() => {
    if (!bodyUrl) { setBodyDim(null); return }
    const img = new window.Image()
    img.onload = () => setBodyDim({ w: img.naturalWidth, h: img.naturalHeight })
    img.src = bodyUrl
  }, [bodyUrl])

  useEffect(() => {
    const fetchPresets = () => {
      api.getTryonPresets().then(presets => {
        setLooks(presets.map((p: any) => ({
          id: p.id,
          name: p.name,
          thumbnail: p.thumbnail || '',
          layers: (p.layers || []).map((l: any) => ({
            ...l,
            garment: garments.find((g: any) => g.id === l.garmentId) || l.garment || { id: '', name: '', imageUrl: l.url, type: 'top' },
          })),
          rating: p.rating,
          occasion: p.occasion,
        })))
      }).catch(() => {})
    };
    const token = localStorage.getItem('beyour_token');
    if (token) fetchPresets();
    const onUserLoaded = () => fetchPresets();
    window.addEventListener('ev:user-loaded', onUserLoaded);
    return () => window.removeEventListener('ev:user-loaded', onUserLoaded);
  }, [])

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 640 || 'ontouchstart' in window)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  // El lienzo cambia de tamaño (barra de la prenda, girar el móvil…): se vuelve a medir siempre, aunque el
  // elemento se monte de nuevo. Sin esto la foto y las prendas se descolocan.
  const resizeObs = useRef<ResizeObserver | null>(null)
  const setContainerEl = useCallback((el: HTMLDivElement | null) => {
    (containerRef as React.MutableRefObject<HTMLDivElement | null>).current = el
    resizeObs.current?.disconnect()
    resizeObs.current = null
    if (!el) return
    const obs = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect
        if (width > 0 && height > 0) {
          setContainerSize(prev => (Math.abs(prev.w - width) < 0.5 && Math.abs(prev.h - height) < 0.5 ? prev : { w: width, h: height }))
        }
      }
    })
    obs.observe(el)
    resizeObs.current = obs
  }, [])
  useEffect(() => () => resizeObs.current?.disconnect(), [])

  const gesture = useRef({
    mode: 'idle' as 'idle' | 'drag' | 'resize' | 'rotate',
    dragIdx: -1, lx: 0, ly: 0,
    handle: '' as string,
    centerNX: 0, centerNY: 0, startW: 0, startH: 0, startR: 0, startX: 0, startY: 0,
    pinch: false, pDist: 0, pAngle: 0, sW: 0, sH: 0, sR: 0,
    wasDragged: false,
    velocity: { x: 0, y: 0 },
    lastMoveTime: 0,
    velocityHistory: [] as Array<{ dx: number; dy: number; dt: number }>,
    momentumRaf: 0,
  })

  const getScale = useCallback(() => {
    const c = containerRef.current
    if (!c || !bodyDim) return 1
    return c.clientWidth / bodyDim.w
  }, [bodyDim])

  const screenToNatural = useCallback((sx: number, sy: number) => {
    const c = containerRef.current
    if (!c || !bodyDim) return { nx: sx, ny: sy }
    const rect = c.getBoundingClientRect()
    const cW = rect.width, cH = rect.height
    const bAspect = bodyDim.w / bodyDim.h
    const cAspect = cW / cH
    let rW: number, rH: number
    if (cAspect > bAspect) { rH = cH; rW = cH * bAspect } else { rW = cW; rH = cW / bAspect }
    const oX = (cW - rW) / 2, oY = (cH - rH) / 2
    const lx = sx - rect.left - oX
    const ly = sy - rect.top - oY
    const nx = (lx / rW) * bodyDim.w
    const ny = (ly / rH) * bodyDim.h
    return { nx, ny }
  }, [bodyDim])

  const updateLayer = useCallback((idx: number, patch: Partial<Layer>) => {
    if (gesture.current.mode !== 'idle') {
      // Direct DOM update during gestures — no React re-render
      Object.assign(layersRef.current[idx], patch)
      const el = garmentEls.current[idx]
      if (el && bodyDim) {
        const l = layersRef.current[idx]
        const pctX = (v: number, base: number) => `${(v / (base || 1)) * 100}%`
        el.style.left = pctX(l.x, bodyDim.w)
        el.style.top = pctX(l.y, bodyDim.h)
        el.style.width = pctX(l.w, bodyDim.w)
        el.style.height = pctX(l.h, bodyDim.h)
        el.style.transform = `rotate(${l.rotation}deg) scaleX(${l.flipX ? -1 : 1}) scaleY(${l.flipY ? -1 : 1})`
        el.style.opacity = String(l.opacity)
      }
      return
    }
    setLayers(p => p.map((l, i) => i === idx ? { ...l, ...patch } : l))
  }, [bodyDim])

  const syncLayerState = useCallback(() => {
    setLayers(prev => prev.map((l, i) => {
      const ref = layersRef.current[i]
      return ref ? { ...l, x: ref.x, y: ref.y, w: ref.w, h: ref.h, rotation: ref.rotation, opacity: ref.opacity, flipX: ref.flipX, flipY: ref.flipY } : l
    }))
  }, [])

  const moveLayerUp = useCallback(() => {
    if (active < 0 || active >= layers.length - 1) return
    setLayers(p => { const arr = [...p]; [arr[active], arr[active + 1]] = [arr[active + 1], arr[active]]; return arr })
    setActive(active + 1); activeRef.current = active + 1
  }, [active, layers.length])

  const moveLayerDown = useCallback(() => {
    if (active <= 0) return
    setLayers(p => { const arr = [...p]; [arr[active], arr[active - 1]] = [arr[active - 1], arr[active]]; return arr })
    setActive(active - 1); activeRef.current = active - 1
  }, [active])

  useEffect(() => {
    if (step !== 'tryon') return
    const g = gesture.current

    const trackVelocity = (dx: number, dy: number) => {
      const now = performance.now()
      const dt = now - g.lastMoveTime
      g.lastMoveTime = now
      if (dt > 0 && dt < 100) {
        g.velocityHistory.push({ dx, dy, dt })
        if (g.velocityHistory.length > 5) g.velocityHistory.shift()
      }
    }

    const calcAvgVelocity = () => {
      const hist = g.velocityHistory
      if (hist.length === 0) return { x: 0, y: 0 }
      let totalDx = 0, totalDy = 0, totalDt = 0
      for (const h of hist) { totalDx += h.dx; totalDy += h.dy; totalDt += h.dt }
      if (totalDt === 0) return { x: 0, y: 0 }
      const scale = 1000 / totalDt
      return { x: totalDx * scale, y: totalDy * scale }
    }

    const applyMomentum = (vx: number, vy: number, idx: number) => {
      if (g.momentumRaf) cancelAnimationFrame(g.momentumRaf)
      const friction = 0.92
      let curVx = vx, curVy = vy
      const tick = () => {
        if (Math.abs(curVx) < 0.5 && Math.abs(curVy) < 0.5) {
          syncLayerState()
          return
        }
        curVx *= friction
        curVy *= friction
        const ls = layersRef.current
        const l = ls[idx]
        if (!l) return
        const dt = 16
        updateLayer(idx, { x: l.x + curVx * dt / 1000, y: l.y + curVy * dt / 1000 })
        g.momentumRaf = requestAnimationFrame(tick)
      }
      g.momentumRaf = requestAnimationFrame(tick)
    }

    const onMM = (e: MouseEvent) => {
      if (g.mode === 'idle' || g.dragIdx < 0) return
      const ls = layersRef.current
      const l = ls[g.dragIdx]
      if (!l) return
      g.wasDragged = true

      if (g.mode === 'drag') {
        const { nx, ny } = screenToNatural(e.clientX, e.clientY)
        const dx = nx - g.lx, dy = ny - g.ly
        g.lx = nx; g.ly = ny
        trackVelocity(dx, dy)
        updateLayer(g.dragIdx, { x: l.x + dx, y: l.y + dy })
      } else if (g.mode === 'resize') {
        const { nx, ny } = screenToNatural(e.clientX, e.clientY)
        const rad = (-l.rotation * Math.PI) / 180
        const cos = Math.cos(rad), sin = Math.sin(rad)
        const dx = nx - g.centerNX, dy = ny - g.centerNY
        const localX = dx * cos - dy * sin
        const localY = dx * sin + dy * cos
        const isEdge = g.handle.startsWith('e')
        let newW = g.startW, newH = g.startH
        if (isEdge) {
          const axis = g.handle[1]
          if (axis === 't' || axis === 'b') { newH = Math.max(40, Math.abs(localY) * 2) }
          else { newW = Math.max(40, Math.abs(localX) * 2) }
        } else {
          const isTop = g.handle.includes('t')
          const isLeft = g.handle.includes('l')
          if (isLeft) { newW = Math.max(40, g.startW - localX * 2) } else { newW = Math.max(40, g.startW + localX * 2) }
          if (isTop) { newH = Math.max(40, g.startH - localY * 2) } else { newH = Math.max(40, g.startH + localY * 2) }
          const ratio = g.startW / g.startH
          newH = newW / ratio
        }
        const cx = g.startX + g.startW / 2
        const cy = g.startY + g.startH / 2
        updateLayer(g.dragIdx, { w: newW, h: newH, x: cx - newW / 2, y: cy - newH / 2 })
      } else if (g.mode === 'rotate') {
        const { nx, ny } = screenToNatural(e.clientX, e.clientY)
        const cx = l.x + l.w / 2, cy = l.y + l.h / 2
        let angle = Math.atan2(ny - cy, nx - cx) * 180 / Math.PI + 90
        if (e.shiftKey) { angle = Math.round(angle / 15) * 15 }
        updateLayer(g.dragIdx, { rotation: angle })
      }
    }

    const onMU = () => {
      if (g.wasDragged && g.dragIdx >= 0) {
        syncLayerState()
        pushHistory(layersRef.current)
        if (g.mode === 'drag') {
          const v = calcAvgVelocity()
          if (Math.abs(v.x) > 50 || Math.abs(v.y) > 50) {
            applyMomentum(v.x, v.y, g.dragIdx)
          }
        }
      }
      g.mode = 'idle'; g.dragIdx = -1; g.wasDragged = false
      g.velocityHistory = []
    }

    const onTM = (e: TouchEvent) => {
      if (e.touches.length === 2 && g.dragIdx >= 0) {
        e.preventDefault()
        const t0 = e.touches[0], t1 = e.touches[1]
        const d = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)
        const a = Math.atan2(t1.clientY - t0.clientY, t1.clientX - t0.clientX) * 180 / Math.PI
        const ratio = d / g.pDist
        const rot = g.sR + (a - g.pAngle)
        updateLayer(g.dragIdx, {
          w: Math.max(40, g.sW * ratio), h: Math.max(40, g.sH * ratio),
          rotation: rot,
        })
      } else if (e.touches.length === 1 && g.mode !== 'idle' && g.dragIdx >= 0) {
        e.preventDefault()
        const t = e.touches[0]
        const ls = layersRef.current
        const l = ls[g.dragIdx]
        if (!l) return
        g.wasDragged = true

        if (g.mode === 'drag') {
          const { nx, ny } = screenToNatural(t.clientX, t.clientY)
          const dx = nx - g.lx, dy = ny - g.ly
          g.lx = nx; g.ly = ny
          trackVelocity(dx, dy)
          updateLayer(g.dragIdx, { x: l.x + dx, y: l.y + dy })
        } else if (g.mode === 'resize') {
          const { nx, ny } = screenToNatural(t.clientX, t.clientY)
          const rad = (-l.rotation * Math.PI) / 180
          const cos = Math.cos(rad), sin = Math.sin(rad)
          const dx = nx - g.centerNX, dy = ny - g.centerNY
          const localX = dx * cos - dy * sin
          const localY = dx * sin + dy * cos
          const isEdge = g.handle.startsWith('e')
          let newW = g.startW, newH = g.startH
          if (isEdge) {
            const axis = g.handle[1]
            if (axis === 't' || axis === 'b') { newH = Math.max(40, Math.abs(localY) * 2) }
            else { newW = Math.max(40, Math.abs(localX) * 2) }
          } else {
            const isTop = g.handle.includes('t')
            const isLeft = g.handle.includes('l')
            if (isLeft) { newW = Math.max(40, g.startW - localX * 2) } else { newW = Math.max(40, g.startW + localX * 2) }
            if (isTop) { newH = Math.max(40, g.startH - localY * 2) } else { newH = Math.max(40, g.startH + localY * 2) }
            const ratio = g.startW / g.startH
            newH = newW / ratio
          }
          const cx = g.startX + g.startW / 2
          const cy = g.startY + g.startH / 2
          updateLayer(g.dragIdx, { w: newW, h: newH, x: cx - newW / 2, y: cy - newH / 2 })
        } else if (g.mode === 'rotate') {
          const { nx, ny } = screenToNatural(t.clientX, t.clientY)
          const cx = l.x + l.w / 2, cy = l.y + l.h / 2
          let angle = Math.atan2(ny - cy, nx - cx) * 180 / Math.PI + 90
          updateLayer(g.dragIdx, { rotation: angle })
        }
      }
    }

    const onTE = () => {
      if (g.wasDragged && g.dragIdx >= 0) {
        syncLayerState()
        pushHistory(layersRef.current)
        if (g.mode === 'drag') {
          const v = calcAvgVelocity()
          if (Math.abs(v.x) > 50 || Math.abs(v.y) > 50) {
            applyMomentum(v.x, v.y, g.dragIdx)
          }
        }
      }
      g.mode = 'idle'; g.dragIdx = -1; g.pinch = false; g.wasDragged = false
      g.velocityHistory = []
    }

    const onW = (e: WheelEvent) => {
      if (activeRef.current < 0) return
      const ai = activeRef.current
      const ls = layersRef.current
      if (ai >= ls.length) return
      e.preventDefault()
      const l = ls[ai]
      const f = e.deltaY > 0 ? 0.95 : 1.05
      const newW = Math.max(40, l.w * f)
      const newH = Math.max(40, l.h * f)
      updateLayer(ai, { w: newW, h: newH, x: l.x + (l.w - newW) / 2, y: l.y + (l.h - newH) / 2 })
    }

    window.addEventListener('mousemove', onMM)
    window.addEventListener('mouseup', onMU)
    window.addEventListener('touchmove', onTM, { passive: false })
    window.addEventListener('touchend', onTE)
    window.addEventListener('wheel', onW, { passive: false })

    return () => {
      if (g.momentumRaf) cancelAnimationFrame(g.momentumRaf)
      window.removeEventListener('mousemove', onMM)
      window.removeEventListener('mouseup', onMU)
      window.removeEventListener('touchmove', onTM)
      window.removeEventListener('touchend', onTE)
      window.removeEventListener('wheel', onW)
    }
  }, [step, screenToNatural, updateLayer, pushHistory])

  // ─── Zoom/pan handlers (container-level) ──────────────────────
  const pinchRef = useRef({ dist: 0, zoom: 1, targetZoom: 1, raf: 0 })
  const lastTapRef = useRef(0)
  const panStartRef = useRef({ x: 0, y: 0, px: 0, py: 0 })

  useEffect(() => {
    if (step !== 'tryon' || !containerRef.current) return
    const el = containerRef.current

    const smoothZoom = (target: number) => {
      pinchRef.current.targetZoom = target
      if (pinchRef.current.raf) cancelAnimationFrame(pinchRef.current.raf)
      const animate = () => {
        const current = pinchRef.current.zoom
        const diff = pinchRef.current.targetZoom - current
        if (Math.abs(diff) < 0.005) {
          setZoom(pinchRef.current.targetZoom)
          pinchRef.current.zoom = pinchRef.current.targetZoom
          return
        }
        const next = current + diff * 0.2
        pinchRef.current.zoom = next
        setZoom(next)
        pinchRef.current.raf = requestAnimationFrame(animate)
      }
      pinchRef.current.raf = requestAnimationFrame(animate)
    }

    const onTouchStart = (e: TouchEvent) => {
      const target = e.target as HTMLElement
      const onGarment = target?.closest('[data-garment]') || target?.closest('[data-handle]')

      if (e.touches.length === 2 && !onGarment) {
        e.preventDefault()
        const t0 = e.touches[0], t1 = e.touches[1]
        pinchRef.current = { ...pinchRef.current, dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY), zoom: zoom }
      } else if (e.touches.length === 1 && !onGarment) {
        const now = Date.now()
        if (now - lastTapRef.current < 300) {
          e.preventDefault()
          lastTapRef.current = 0
          if (zoom > 1) { smoothZoom(1); setPan({ x: 0, y: 0 }) }
          else { smoothZoom(2); setPan({ x: 0, y: 0 }) }
          return
        }
        lastTapRef.current = now
        if (zoom > 1) {
          panStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, px: pan.x, py: pan.y }
        }
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchRef.current.dist > 0) {
        e.preventDefault()
        const t0 = e.touches[0], t1 = e.touches[1]
        const d = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)
        const newZoom = Math.min(3, Math.max(1, pinchRef.current.zoom * (d / pinchRef.current.dist)))
        smoothZoom(newZoom)
        if (newZoom <= 1) setPan({ x: 0, y: 0 })
      } else if (e.touches.length === 1 && zoom > 1 && gesture.current.mode === 'idle' && !(e.target as HTMLElement)?.closest?.('[data-garment]')) {
        const dx = e.touches[0].clientX - panStartRef.current.x
        const dy = e.touches[0].clientY - panStartRef.current.y
        setPan({ x: panStartRef.current.px + dx / zoom, y: panStartRef.current.py + dy / zoom })
      }
    }

    const onTouchEnd = () => { pinchRef.current.dist = 0 }

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const delta = e.deltaY > 0 ? 0.9 : 1.1
        const target = Math.min(3, Math.max(1, zoom * delta))
        smoothZoom(target)
        if (target <= 1) setPan({ x: 0, y: 0 })
      }
    }

    el.addEventListener('touchstart', onTouchStart, { passive: false })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    el.addEventListener('touchend', onTouchEnd)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('wheel', onWheel)
      if (pinchRef.current.raf) cancelAnimationFrame(pinchRef.current.raf)
    }
  }, [step, zoom, pan])

  const pick = async (src: CameraSource) => {
    try {
      setError(null)
      const { dataUrl } = await pickPhoto(src)
      setBodyUrl(dataUrl)
      saveBodyPhoto(dataUrl)
      loadBodyPhotos().then(setPhotoList)
      setStep('select')
    } catch (e: any) { if (e?.message !== 'User cancelled') setError('No se pudo obtener la foto.') }
  }

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; if (!f) return
    const r = new FileReader(); r.onloadend = () => {
      const url = r.result as string
      setBodyUrl(url)
      saveBodyPhoto(url)
      loadBodyPhotos().then(setPhotoList)
      setStep('select')
    }; r.readAsDataURL(f)
  }

  const selectPhoto = (url: string) => {
    setBodyUrl(url)
    saveBodyPhoto(url)
    setStep('select')
  }

  const deletePhoto = async (url: string, e: React.MouseEvent) => {
    e.stopPropagation()
    await removeBodyPhoto(url)
    const updated = await loadBodyPhotos()
    setPhotoList(updated)
    if (bodyUrl === url && updated.length > 0) {
      setBodyUrl(updated[0])
    } else if (updated.length === 0) {
      setBodyUrl(null)
      setBodyDim(null)
      setStep('photo')
    }
  }

  const toggle = (g: Garment) => setSelIds(p => { const n = new Set(p); n.has(g.id) ? n.delete(g.id) : n.add(g.id); return n })

  const process = async () => {
    if (selIds.size === 0 || !bodyUrl || !bodyDim) return
    setBusy(true); setDetecting(true); setError(null)
    try {
      let pose = bodyPose
      if (!pose) { pose = await detectBodyPose(bodyUrl); if (pose) setBodyPose(pose) }
      setDetecting(false)

      const newLayers: Layer[] = []
      for (const g of garments.filter(g => selIds.has(g.id))) {
        const exists = layers.find(l => l.garment.id === g.id)
        if (exists) { newLayers.push(exists); continue }
        let url = g.imageUrl
        try { url = await removeBg(g.imageUrl) } catch {}
        const p = fitToImage(pose, g.type, autoPos(pose, g.type, bodyDim.w, bodyDim.h), await imageAspect(url), bodyDim.w, bodyDim.h)
        newLayers.push({
          id: `${g.id}_${Date.now()}`, garment: g, url,
          x: p.x, y: p.y, w: p.w, h: p.h,
          rotation: 0, opacity: 1, flipX: false, flipY: false, locked: false,
        })
      }
      const merged = [...layers.filter(l => !selIds.has(l.garment.id) || newLayers.some(n => n.garment.id === l.garment.id)), ...newLayers.filter(n => !layers.some(l => l.garment.id === n.garment.id))]
      setLayers(merged)
      layersRef.current = merged
      pushHistory(merged)
      setStep('tryon')
    } catch { setDetecting(false); setError('Error procesando prendas.') }
    setBusy(false)
  }

  const wearGarment = async (g: Garment) => {
    if (!bodyUrl || !bodyDim || wearingId) return
    const existing = layers.findIndex(l => l.garment.id === g.id)
    if (existing >= 0) { setActive(existing); activeRef.current = existing; return }
    setWearingId(g.id); setError(null)
    try {
      let pose = bodyPose
      if (!pose) { pose = await detectBodyPose(bodyUrl); if (pose) setBodyPose(pose) }
      let url = g.imageUrl
      try { url = await removeBg(g.imageUrl) } catch {}
      const p = fitToImage(pose, g.type, autoPos(pose, g.type, bodyDim.w, bodyDim.h), await imageAspect(url), bodyDim.w, bodyDim.h)
      const layer: Layer = { id: `${g.id}_${Date.now()}`, garment: g, url, x: p.x, y: p.y, w: p.w, h: p.h, rotation: 0, opacity: 1, flipX: false, flipY: false, locked: false }
      const next = [...layersRef.current, layer]
      setLayers(next); layersRef.current = next; pushHistory(next)
      setActive(next.length - 1); activeRef.current = next.length - 1
      setSelIds(prev => new Set(prev).add(g.id))
      setHintSeen(true)
      successImpact()
    } catch {
      setError('No se pudo poner la prenda.')
    } finally {
      setWearingId(null)
    }
  }

  const save = async (transparent = false) => {
    if (!bodyUrl || !bodyDim) return
    setStep('saving')
    try {
      const name = lookName.trim() || `Look ${new Date().toLocaleDateString('es')}`
      const dataUrl = await exportCanvas(bodyUrl, layers.map(l => ({
        url: l.url, t: { x: l.x, y: l.y, width: l.w, height: l.h, rotation: l.rotation, opacity: l.opacity, flipX: l.flipX, flipY: l.flipY }
      })), bodyDim.w, bodyDim.h, { transparent, mirror, resolution: exportRes, backgroundColor: darkBg ? '#111' : undefined })
      const res = await fetch(dataUrl); const blob = await res.blob()
      await api.saveLookWithImage(name, layers.map(l => l.garment.id), blob)
      setSavedImage(dataUrl); setSavedName(name); setConfetti(true)
      successImpact(); setStep('saved')
      requestReview()
    } catch { errorImpact(); setError('No se pudo guardar.'); setStep('tryon') }
  }

  const downloadImage = async () => {
    if (!bodyUrl || !bodyDim) return
    try {
      const dataUrl = await exportCanvas(bodyUrl, layers.map(l => ({
        url: l.url, t: { x: l.x, y: l.y, width: l.w, height: l.h, rotation: l.rotation, opacity: l.opacity, flipX: l.flipX, flipY: l.flipY }
      })), bodyDim.w, bodyDim.h, { transparent: false, mirror, resolution: exportRes, backgroundColor: darkBg ? '#111' : undefined })
      const res = await fetch(dataUrl); const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${lookName.trim() || 'look'}_${Date.now()}.png`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      successImpact()
    } catch { errorImpact(); setError('No se pudo descargar.') }
  }

  const shareOutfit = async () => {
    if (!bodyUrl || !bodyDim || layers.length === 0) return
    try {
      const dataUrl = await exportCanvas(bodyUrl, layers.map(l => ({
        url: l.url, t: { x: l.x, y: l.y, width: l.w, height: l.h, rotation: l.rotation, opacity: l.opacity, flipX: l.flipX, flipY: l.flipY }
      })), bodyDim.w, bodyDim.h, { transparent: false, mirror, resolution: 'hd', backgroundColor: darkBg ? '#111' : undefined })
      const res = await fetch(dataUrl); const blob = await res.blob()
      const file = new File([blob], 'outfit.png', { type: 'image/png' })
      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], text: 'Mira mi outfit en EstiloVivo!' })
      } else {
        const url = URL.createObjectURL(blob)
        window.open(`https://wa.me/?text=Mira%20mi%20outfit!&media=${url}`, '_blank')
        setTimeout(() => URL.revokeObjectURL(url), 5000)
      }
      successImpact()
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return
      errorImpact(); setError('No se pudo compartir.')
    }
  }

  const shareToSocial = async () => {
    if (!bodyUrl || !bodyDim || layers.length === 0) return
    try {
      const dataUrl = await exportCanvas(bodyUrl, layers.map(l => ({
        url: l.url, t: { x: l.x, y: l.y, width: l.w, height: l.h, rotation: l.rotation, opacity: l.opacity, flipX: l.flipX, flipY: l.flipY }
      })), bodyDim.w, bodyDim.h, { transparent: false, mirror, resolution: 'hd', backgroundColor: darkBg ? '#111' : undefined })
      const res = await fetch(dataUrl); const blob = await res.blob()
      const name = lookName.trim() || `Look ${Date.now()}`
      const garmentIds = layers.map(l => l.garment.id)
      const saved = await api.saveLookWithImage(name, garmentIds, blob, true)
      const lookId = saved?.id
      const shareUrl = lookId ? `${window.location.origin}/look/${lookId}` : `${window.location.origin}/social`
      const shareText = `Mira mi outfit en EstiloVivo! ${shareUrl}`
      if (navigator.share) {
        await navigator.share({ title: name, text: shareText, url: shareUrl })
      } else {
        window.open(`https://wa.me/?text=${encodeURIComponent(shareText)}`, '_blank')
      }
      successImpact()
      setError(null)
      setToast('Link copiado')
      setTimeout(() => setToast(null), 2000)
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return
      errorImpact(); setError('No se pudo compartir.')
    }
  }

  const removeLayer = (idx: number) => {
    const gone = layers[idx]
    if (gone) setSelIds(prev => { const n = new Set(prev); n.delete(gone.garment.id); return n })
    const next = layers.filter((_, i) => i !== idx)
    setLayers(next); layersRef.current = next; pushHistory(next)
    setActive(-1); activeRef.current = -1
  }

  const openRetouch = async (idx: number) => {
    const l = layers[idx]
    if (!l || preparingRetouch) return
    setPreparingRetouch(true)
    try {
      const r = await prepareRetouch(l.garment.imageUrl)
      setRetouch({ idx, ...r })
    } catch {
      setToast('No se pudo abrir el retoque'); setTimeout(() => setToast(null), 2500)
    } finally {
      setPreparingRetouch(false)
    }
  }

  const applyRetouch = async (tight: string) => {
    if (!retouch) return
    const l = layers[retouch.idx]
    setRetouch(null)
    if (!l) return
    setCut(l.garment.imageUrl, tight)
    // Misma anchura y posición; la altura sigue la nueva forma de la prenda
    const aspect = await new Promise<number>(res => { const i = new window.Image(); i.onload = () => res(i.naturalHeight / Math.max(1, i.naturalWidth)); i.onerror = () => res(l.h / Math.max(1, l.w)); i.src = tight })
    const next = layers.map((x, i) => (i === retouch.idx ? { ...x, url: tight, h: x.w * aspect } : x))
    setLayers(next); layersRef.current = next; pushHistory(next)
  }

  const resetPos = () => {
    if (active < 0 || !bodyDim) return
    const p = autoPos(bodyPose, layers[active].garment.type, bodyDim.w, bodyDim.h)
    updateLayer(active, { x: p.x, y: p.y, w: p.w, h: p.h, rotation: 0 })
    pushHistory(layersRef.current)
  }

  const saveLook = async (name: string) => {
    if (!bodyUrl || layers.length === 0) return
    const canvas = document.createElement('canvas')
    canvas.width = 120; canvas.height = 160
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#f0f0f0'; ctx.fillRect(0, 0, 120, 160)
    const img = new window.Image(); img.crossOrigin = 'anonymous'
    img.onload = async () => {
      const bAspect = img.width / img.height
      let dw = 120, dh = 160
      if (bAspect > 120 / 160) { dh = 120 / bAspect } else { dw = 160 * bAspect }
      ctx.drawImage(img, (120 - dw) / 2, (160 - dh) / 2, dw, dh)
      const thumbnail = canvas.toDataURL('image/jpeg', 0.6)
      try {
        const saved = await api.saveTryonPreset({
          name,
          thumbnail,
          layers: layers.map(l => ({
            id: l.id, garmentId: l.garment.id, url: l.url,
            x: l.x, y: l.y, w: l.w, h: l.h,
            rotation: l.rotation, opacity: l.opacity,
            flipX: l.flipX, flipY: l.flipY, locked: l.locked,
          })),
          rating: savingRating || undefined,
          occasion: saveOccasion || undefined,
        })
        setLooks(prev => [...prev, { ...saved, layers: layers.map(l => ({ ...l })) }])
        setSavingRating(0)
        setSaveOccasion('')
        setShowNameInput(false)
        successImpact()
        setToast('Look guardado')
        setTimeout(() => setToast(null), 2000)
      } catch { errorImpact(); setToast('Error al guardar'); setTimeout(() => setToast(null), 2000) }
    }
    img.src = bodyUrl
  }

  const loadLook = (preset: typeof looks[0]) => {
    setLayers(preset.layers.map(l => ({ ...l })))
    setActive(-1); activeRef.current = -1
    pushHistory(preset.layers.map(l => ({ ...l })))
    successImpact()
  }

  const deleteLook = async (id: string) => {
    setLooks(prev => prev.filter(p => p.id !== id))
    api.deleteTryonPreset(id).catch(() => {})
  }

  const renameLook = async (id: string, name: string) => {
    setLooks(prev => prev.map(l => l.id === id ? { ...l, name } : l))
    api.updateTryonPreset(id, { name }).catch(() => {})
  }

  const exportSingleLayer = async (layer: Layer) => {
    if (!bodyUrl || !bodyDim) return
    try {
      const dataUrl = await exportCanvas(bodyUrl, [{
        url: layer.url, t: { x: layer.x, y: layer.y, width: layer.w, height: layer.h, rotation: layer.rotation, opacity: layer.opacity, flipX: layer.flipX, flipY: layer.flipY }
      }], bodyDim.w, bodyDim.h, { transparent: true, mirror, resolution: 'hd' })
      const res = await fetch(dataUrl); const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `${layer.garment.name || 'prenda'}_${Date.now()}.png`
      document.body.appendChild(a); a.click(); document.body.removeChild(a)
      URL.revokeObjectURL(url)
      successImpact()
      setToast('Prenda exportada')
      setTimeout(() => setToast(null), 2000)
    } catch { errorImpact() }
  }

  const exportForChallenge = async (preset: typeof looks[0]) => {
    if (!bodyUrl || !bodyDim) return
    try {
      const dataUrl = await exportCanvas(bodyUrl, preset.layers.map(l => ({
        url: l.url, t: { x: l.x, y: l.y, width: l.w, height: l.h, rotation: l.rotation, opacity: l.opacity, flipX: l.flipX, flipY: l.flipY }
      })), bodyDim.w, bodyDim.h, { transparent: false, mirror, resolution: 'hd', backgroundColor: darkBg ? '#111' : undefined })
      const res = await fetch(dataUrl); const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `reto_${preset.name}_${Date.now()}.png`
      document.body.appendChild(a); a.click(); document.body.removeChild(a)
      URL.revokeObjectURL(url)
      successImpact()
    } catch { errorImpact() }
  }

  const SGuide = () => (
    <div className="flex-1 overflow-y-auto p-4 pb-24"><PoseGuide onStart={() => setStep('photo')} /></div>
  )

  const SPhoto = () => (
    <div className="flex-1 flex flex-col items-center justify-center gap-4 p-4 pb-24">
      <h3 className="text-base font-semibold" style={{ color: 'var(--text-primary)' }}>Sube tu foto</h3>
      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Foto de cuerpo entero, de frente</p>
      <div className="flex gap-3 w-full max-w-xs">
        <button onClick={() => pick('camera')} className="flex-1 flex flex-col items-center gap-2 py-5 rounded-xl" style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-light)' }}>
          <Camera size={28} style={{ color: 'var(--color-primary, #111114)' }} />
          <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>Camara</span>
        </button>
        <button onClick={() => pick('gallery')} className="flex-1 flex flex-col items-center gap-2 py-5 rounded-xl" style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-light)' }}>
          <Image size={28} style={{ color: 'var(--color-primary, #111114)' }} />
          <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>Galeria</span>
        </button>
      </div>
      <label className="w-full max-w-xs">
        <input type="file" accept="image/*" className="hidden" onChange={onFile} />
        <div className="w-full py-3 rounded-xl text-center text-xs font-medium cursor-pointer" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', color: 'var(--text-secondary)', border: '1px dashed var(--border-light)' }}>O selecciona un archivo</div>
      </label>
      {photoList.length > 0 && (
        <div className="w-full max-w-xs mt-2">
          <p className="text-[10px] font-medium mb-2" style={{ color: 'var(--text-muted)' }}>Fotos anteriores</p>
          <div className="flex gap-2 overflow-x-auto pb-2">
            {photoList.map((p, i) => (
              <div key={i} className="relative shrink-0 w-16 h-20 rounded-lg overflow-hidden cursor-pointer" style={{ border: bodyUrl === p ? '2px solid var(--color-primary, #111114)' : '1px solid var(--border-light)' }} onClick={() => selectPhoto(p)}>
                <img alt="Pose de ejemplo" src={p} className="w-full h-full object-cover" />
                <button onClick={e => deletePhoto(p, e)} className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/50 text-white flex items-center justify-center"><X size={8} /></button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )

  const SSelect = () => (
    <div className="flex-1 flex flex-col overflow-hidden">
      {bodyUrl && (
        <div className="relative mx-auto w-28 aspect-[3/4] rounded-xl overflow-hidden mb-2 shrink-0" style={{ border: '1px solid var(--border-light)' }}>
          <img alt="Tu foto de cuerpo entero" src={bodyUrl} className="w-full h-full object-cover" />
          <button onClick={() => { setBodyUrl(null); setBodyDim(null); setStep('photo'); setLayers([]) }} className="absolute top-1 right-1 p-1 rounded-full bg-black/40 text-white"><X size={10} /></button>
        </div>
      )}
      <div className="flex gap-1.5 px-4 mb-2 overflow-x-auto">
        {CATS.map(c => (
          <button key={c.k} onClick={() => setFilter(c.k)} className="px-2.5 py-1 rounded-full text-[10px] font-medium whitespace-nowrap"
            style={{ backgroundColor: filter === c.k ? 'var(--color-primary, #111114)' : 'var(--bg-card)', color: filter === c.k ? 'white' : 'var(--text-secondary)', border: `1px solid ${filter === c.k ? 'var(--color-primary, #111114)' : 'var(--border-light)'}` }}>{c.l}</button>
        ))}
      </div>
      <div className="flex gap-1.5 px-4 mb-2 overflow-x-auto">
        {OCCASIONS.map(o => (
          <button key={o.k} onClick={() => setOccasion(o.k)} className="px-2.5 py-1 rounded-full text-[10px] font-medium whitespace-nowrap"
            style={{ backgroundColor: occasion === o.k ? 'var(--color-primary, #111114)' : 'var(--bg-card)', color: occasion === o.k ? 'white' : 'var(--text-secondary)', border: `1px solid ${occasion === o.k ? 'var(--color-primary, #111114)' : 'var(--border-light)'}` }}>{o.icon} {o.l}</button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto px-4 pb-4">
        <div className="grid grid-cols-3 gap-2">
          {filtered.map(g => (
            <button key={g.id} onClick={() => toggle(g)} className="relative rounded-xl overflow-hidden"
              style={{ border: `2px solid ${selIds.has(g.id) ? 'var(--color-primary, #111114)' : 'var(--border-light)'}`, opacity: selIds.has(g.id) ? 1 : 0.7 }}>
              <img src={g.imageUrl} alt={g.name} className="w-full aspect-square object-cover" />
              {selIds.has(g.id) && <div className="absolute top-1 right-1 w-4 h-4 rounded-full flex items-center justify-center text-white text-[8px] font-bold" style={{ backgroundColor: 'var(--color-primary, #111114)' }}>✓</div>}
            </button>
          ))}
        </div>
      </div>
      <div className="p-4 border-t space-y-2" style={{ borderColor: 'var(--border-light)' }}>
        <button onClick={() => { const first = [...selIds][0]; if (first) setIdeasFor(first) }} disabled={selIds.size !== 1 || busy}
          className="w-full py-3 rounded-xl text-sm font-semibold disabled:opacity-40 border"
          style={{ borderColor: 'var(--color-primary, #111114)', color: 'var(--color-primary, #111114)' }}>
          {selIds.size === 1 ? 'Tengo esto, dame ideas' : 'Elige 1 prenda para pedir ideas'}
        </button>
        <button onClick={process} disabled={selIds.size === 0 || busy}
          className="w-full py-3 rounded-xl text-sm font-semibold text-white disabled:opacity-40 flex items-center justify-center gap-2"
          style={{ backgroundColor: 'var(--color-primary, #111114)' }}>
          {(busy || detecting) && <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
          {detecting ? 'Detectando pose...' : busy ? 'Recortando la ropa...' : `Probar (${selIds.size})`}
        </button>
      </div>
    </div>
  )

  const STryon = () => {
    const cur = active >= 0 ? layers[active] : null

    const onGarmentDown = (e: React.MouseEvent, idx: number) => {
      e.stopPropagation()
      if (layersRef.current[idx]?.locked) return
      setActive(idx); activeRef.current = idx
      const l = layersRef.current[idx]
      const g = gesture.current
      g.mode = 'drag'; g.dragIdx = idx; g.wasDragged = false
      const { nx, ny } = screenToNatural(e.clientX, e.clientY)
      g.lx = nx; g.ly = ny
    }

    const onGarmentTouch = (e: React.TouchEvent, idx: number) => {
      e.stopPropagation()
      if (layersRef.current[idx]?.locked) return
      setActive(idx); activeRef.current = idx
      const t = e.touches[0]
      const g = gesture.current
      if (e.touches.length === 2) {
        const t1 = e.touches[1]
        g.pinch = true; g.pDist = Math.hypot(t1.clientX - t.clientX, t1.clientY - t.clientY)
        g.pAngle = Math.atan2(t1.clientY - t.clientY, t1.clientX - t.clientX) * 180 / Math.PI
        g.sW = layersRef.current[idx].w; g.sH = layersRef.current[idx].h; g.sR = layersRef.current[idx].rotation
      } else {
        g.mode = 'drag'; g.dragIdx = idx; g.wasDragged = false
        const { nx, ny } = screenToNatural(t.clientX, t.clientY)
        g.lx = nx; g.ly = ny
      }
    }

    const onHandleDown = (e: React.MouseEvent, idx: number, handle: string) => {
      e.stopPropagation(); e.preventDefault()
      if (layersRef.current[idx]?.locked) return
      setActive(idx); activeRef.current = idx
      const l = layersRef.current[idx]
      const g = gesture.current
      if (handle === 'rotate') {
        g.mode = 'rotate'; g.dragIdx = idx
      } else {
        g.mode = 'resize'; g.dragIdx = idx; g.handle = handle
        g.centerNX = l.x + l.w / 2; g.centerNY = l.y + l.h / 2
        g.startW = l.w; g.startH = l.h; g.startX = l.x; g.startY = l.y
      }
    }

    const onHandleTouch = (e: React.TouchEvent, idx: number, handle: string) => {
      e.stopPropagation()
      if (layersRef.current[idx]?.locked) return
      setActive(idx); activeRef.current = idx
      const l = layersRef.current[idx]
      const g = gesture.current
      if (handle === 'rotate') {
        g.mode = 'rotate'; g.dragIdx = idx
      } else {
        g.mode = 'resize'; g.dragIdx = idx; g.handle = handle
        g.centerNX = l.x + l.w / 2; g.centerNY = l.y + l.h / 2
        g.startW = l.w; g.startH = l.h; g.startX = l.x; g.startY = l.y
      }
    }

    const onCanvasClick = (e: React.MouseEvent) => {
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'IMG' || (e.target as HTMLElement).dataset.handle) return
      setActive(-1); activeRef.current = -1
    }

    const pct = (v: number, base: number) => `${(v / (base || 1)) * 100}%`

    return (
      <div className="flex-1 flex flex-col overflow-hidden relative">
        <div ref={setContainerEl} onClick={(e) => { onCanvasClick(e); if (isMobile) setShowControls(false) }}
          className="mx-3 mt-2 rounded-2xl overflow-hidden relative flex-1 min-h-0" style={{ minHeight: 240, border: '1px solid var(--border-light)', background: darkBg ? '#111' : 'radial-gradient(120% 90% at 50% 0%, color-mix(in srgb, var(--color-primary, #ff4d94) 16%, #ffffff), color-mix(in srgb, var(--color-primary, #ff4d94) 6%, #f6f6f8))' }}>
          {bodyUrl && bodyDim && (() => {
            const cW = containerSize.w || 300
            const cH = containerSize.h || 400
            const bAspect = bodyDim.w / bodyDim.h
            const cAspect = cW / cH
            let rW: number, rH: number
            if (cAspect > bAspect) { rH = cH; rW = cH * bAspect } else { rW = cW; rH = cW / bAspect }
            const oX = (cW - rW) / 2, oY = (cH - rH) / 2
            return (
              <div className="absolute" style={{ left: oX, top: oY, width: rW, height: rH, transform: `scale(${zoom}) translate(${pan.x}px, ${pan.y}px)`, transformOrigin: 'center center' }}>
                <img alt="Tu foto de cuerpo entero" src={bodyUrl} className="w-full h-full pointer-events-none" draggable={false}
                  style={{ transform: mirror ? 'scaleX(-1)' : undefined }} />
                {layers.map((l, i) => (
                  <img alt="Prenda superpuesta" key={l.id} src={l.url} draggable={false} data-garment="1"
                    ref={el => { if (el) garmentEls.current[i] = el; else delete garmentEls.current[i]; }}
                    onMouseDown={e => onGarmentDown(e, i)}
                    onTouchStart={e => onGarmentTouch(e, i)}
                    className="absolute pointer-events-auto ev-drop"
                    style={{
                      animationDelay: `${i * 90}ms`,
                      left: pct(l.x, bodyDim.w), top: pct(l.y, bodyDim.h),
                      width: pct(l.w, bodyDim.w), height: pct(l.h, bodyDim.h),
                      transform: `rotate(${l.rotation}deg) scaleX(${l.flipX ? -1 : 1}) scaleY(${l.flipY ? -1 : 1})`,
                      opacity: l.opacity,
                      cursor: l.locked ? 'not-allowed' : (i === active ? 'grab' : 'pointer'),
                      willChange: 'transform',
                      touchAction: 'none',
                      zIndex: i === active ? 50 : 10,
                    }}
                  />
                ))}
                {active >= 0 && active < layers.length && (
                  <SelectionHandles
                    layer={layers[active]}
                    bodyDim={bodyDim}
                    containerW={rW}
                    onHandleDown={(e, handle) => onHandleDown(e, active, handle)}
                    onHandleTouch={(e, handle) => onHandleTouch(e, active, handle)}
                  />
                )}
              </div>
            )
          })()}
          {compareMode && bodyUrl && (
            <div className="absolute inset-0 z-[80]"
              onMouseMove={e => { if (e.buttons !== 1) return; const r = containerRef.current?.getBoundingClientRect(); if (r) setComparePos(((e.clientX - r.left) / r.width) * 100) }}
              onTouchMove={e => { const t = e.touches[0]; const r = containerRef.current?.getBoundingClientRect(); if (r) setComparePos(((t.clientX - r.left) / r.width) * 100) }}
            >
              <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${100 - comparePos}% 0 0)` }}>
                <img alt="Tu foto de cuerpo entero" src={bodyUrl} className="w-full h-full object-contain pointer-events-none" draggable={false}
                  style={{ transform: mirror ? 'scaleX(-1)' : undefined }} />
              </div>
              <div className="absolute top-0 bottom-0 w-0.5 bg-white shadow-lg" style={{ left: `${comparePos}%`, zIndex: 81 }}>
                <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-white shadow-lg flex items-center justify-center" style={{ border: '2px solid var(--color-primary, #111114)' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--color-primary)" strokeWidth="2"><path d="M8 3l-5 9 5 9M16 3l5 9-5 9"/></svg>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Pista visual: cómo se usa (desaparece al tocar una prenda) */}
        {!hintSeen && layers.length > 0 && active < 0 && !compareMode && (
          <div className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-5 z-[60] flex items-center gap-3 px-4 py-2.5 rounded-2xl text-white shadow-lg" style={{ backgroundColor: 'rgba(17,17,20,0.78)' }}>
            <Hand size={20} aria-hidden="true" />
            <span className="text-xs font-medium leading-tight">Toca una prenda para moverla<br /><span className="opacity-80">Del perchero de abajo te pones más ropa</span></span>
          </div>
        )}

        {/* Deshacer / rehacer, siempre a mano sobre la foto */}
        <div className="absolute top-4 right-5 z-[60] flex flex-col gap-2">
          <RoundIcon label="Deshacer" onClick={undo} disabled={histIdx <= 0}><Undo2 size={18} /></RoundIcon>
          <RoundIcon label="Rehacer" onClick={redo} disabled={histIdx >= history.length - 1}><Redo2 size={18} /></RoundIcon>
          {zoom > 1 && <RoundIcon label="Quitar zoom" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}><ZoomOut size={18} /></RoundIcon>}
        </div>

        {error && <div className="flex items-center gap-2 px-3 py-2 mx-3 mt-2 rounded-xl text-xs shrink-0" style={{ backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444' }}><X size={14} />{error}</div>}

        {/* Prenda elegida: lo básico para ajustarla */}
        {cur && (
          <div className="mx-3 mt-2 flex items-center gap-2 p-2 rounded-2xl shrink-0" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', border: '1px solid var(--border-light)' }}>
            <img alt="" src={cur.url} className="w-10 h-10 rounded-xl object-contain bg-white" />
            <p className="flex-1 min-w-0 text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }}>{cur.garment.name}</p>
            <MiniTool label="Centrar" onClick={resetPos}><RotateCcw size={18} /></MiniTool>
            <MiniTool label={preparingRetouch ? 'Abriendo…' : 'Retocar'} onClick={() => openRetouch(active)}><Brush size={18} /></MiniTool>
            <MiniTool label="Voltear" on={cur.flipX} onClick={() => updateLayer(active, { flipX: !cur.flipX })}><FlipHorizontal2 size={18} /></MiniTool>
            <MiniTool label="Quitar" danger onClick={() => removeLayer(active)}><Trash2 size={18} /></MiniTool>
          </div>
        )}

        {/* Perchero: todo tu armario colgado de una barra. Toca una prenda para ponértela (o elegirla si ya la llevas).
            El desplegable filtra igual que el armario. */}
        {(() => {
          const rackAll = garments.filter(g => !g.isWashing)
          const counts: Record<string, number> = {}
          rackAll.forEach(g => { const c = categoryOf(g.type); counts[c] = (counts[c] || 0) + 1 })
          const rack = rackAll.filter(g => rackFilter === 'all' || categoryOf(g.type) === rackFilter)
            .sort((x, y) => Number(layers.some(l => l.garment.id === y.id)) - Number(layers.some(l => l.garment.id === x.id)))
          return (
            <div className="mx-3 mt-2 shrink-0">
              <div className="flex items-center justify-between mb-1 px-1">
                <span className="text-xs font-bold" style={{ color: 'var(--text-primary)' }}>Tu perchero</span>
                <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <span className="sr-only">Filtrar el perchero</span>
                  <select value={rackFilter} onChange={e => setRackFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-full text-xs font-semibold outline-none"
                    style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', color: 'var(--text-primary)', border: '1px solid var(--border-light)' }}>
                    <option value="all">Todo ({rackAll.length})</option>
                    {GARMENT_CATEGORIES.filter(c => counts[c.id] || rackFilter === c.id).map(c => (
                      <option key={c.id} value={c.id}>{c.label} ({counts[c.id] || 0})</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="relative">
                <div className="absolute left-0 right-0 top-0 h-1.5 rounded-full" style={{ background: 'linear-gradient(180deg, #c9c9cf, #9d9da6)' }} aria-hidden="true" />
                <div className="flex gap-3 px-2 pt-1 pb-2 overflow-x-auto select-none" role="list" aria-label="Prendas del perchero"
                  onScroll={onRackScroll} onPointerDown={onRackDown} onPointerMove={onRackMove} onPointerUp={onRackUp} onPointerLeave={onRackUp}
                  style={{ scrollbarWidth: 'none', scrollSnapType: 'x mandatory', scrollBehavior: 'smooth', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' }}>
                  {rack.length === 0 && <p className="text-xs py-6 px-2" style={{ color: 'var(--text-muted)' }}>No tienes prendas de este tipo.</p>}
                  {rack.map(g => {
                    const idx = layers.findIndex(l => l.garment.id === g.id)
                    const worn = idx >= 0
                    const on = worn && idx === active
                    return (
                      <div key={g.id} role="listitem" className="shrink-0 flex flex-col items-center"
                        style={{ scrollSnapAlign: 'center', rotate: 'var(--tilt, 0deg)', transformOrigin: '50% 0', transition: 'rotate 0.5s cubic-bezier(.3,1.7,.5,1)' }}>
                        <svg width="22" height="16" viewBox="0 0 22 16" aria-hidden="true" style={{ marginTop: -2 }}>
                  <path d="M11 1 C 7 1, 7 6, 11 6 L 11 9 M 2 15 L 11 9 L 20 15" fill="none" stroke="#8d8d96" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
                        <button onClick={() => { if (rackDrag.current?.moved) return; setSwingId(g.id); setTimeout(() => setSwingId(null), 750); wearGarment(g) }}
                          aria-label={worn ? `Elegir ${g.name}` : `Ponerme ${g.name}`} aria-pressed={worn}
                          className={`w-16 h-[72px] rounded-2xl overflow-hidden bg-white relative shadow-sm ${swingId === g.id ? 'ev-swing' : ''}`}
                          style={{ border: on ? '2.5px solid var(--color-primary, #111114)' : worn ? '2px solid color-mix(in srgb, var(--color-primary, #111114) 45%, white)' : '1px solid var(--border-light)' }}>
                          <img alt="" src={worn ? layers[idx].url : g.imageUrl} className="w-full h-full object-contain p-1.5" loading="lazy" />
                          {worn && <span className="absolute bottom-1 right-1 w-4 h-4 rounded-full flex items-center justify-center text-white" style={{ backgroundColor: 'var(--color-primary, #111114)' }}><Check size={10} /></span>}
                          {wearingId === g.id && <span className="absolute inset-0 flex items-center justify-center bg-white/70"><span className="w-5 h-5 border-2 rounded-full animate-spin" style={{ borderColor: 'var(--color-primary, #111114)', borderTopColor: 'transparent' }} /></span>}
                        </button>
                        <span className="text-[9px] mt-0.5 w-16 truncate text-center" style={{ color: 'var(--text-muted)' }}>{g.name}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )
        })()}

        {/* Barra principal: 4 botones grandes con dibujo y nombre */}
        <div className="grid grid-cols-4 gap-2 p-3 shrink-0">
          <BarButton label="Volver" onClick={() => { setStep('select'); setActive(-1) }}><ArrowLeft size={22} /></BarButton>
          <BarButton label="Ajustes" on={showControls} onClick={() => setShowControls(true)}><SlidersHorizontal size={22} /></BarButton>
          <BarButton label="Compartir" disabled={!bodyUrl || layers.length === 0} onClick={() => setShowShareOptions(true)}><Share2 size={22} /></BarButton>
          <BarButton label="Guardar look" primary disabled={!bodyUrl || layers.length === 0} onClick={() => setShowNameInput(true)}><Save size={22} /></BarButton>
        </div>

        {/* ── Ajustes: el resto de funciones, agrupadas y con dibujos ── */}
        {showControls && (
          <Sheet title="Ajustes" onClose={() => setShowControls(false)}>
            <Section title="Vista">
              <Tile label="Espejo" on={mirror} onClick={() => setMirror(!mirror)}><FlipHorizontal2 size={22} /></Tile>
              <Tile label="Antes / después" on={compareMode} onClick={() => { setCompareMode(!compareMode); setComparePos(50); setShowControls(false) }}><Columns size={22} /></Tile>
              <Tile label={darkBg ? 'Fondo claro' : 'Fondo oscuro'} on={darkBg} onClick={() => { setDarkBg(!darkBg); setZoom(1); setPan({ x: 0, y: 0 }) }}>{darkBg ? <Sun size={22} /> : <Moon size={22} />}</Tile>
              <Tile label={savedLook ? 'Comparar A y B' : 'Guardar como A'} on={!!savedLook} onClick={() => {
                if (savedLook) { setCompareView(true); setShowControls(false) } else { setSavedLook({ layers: layers.map(l => ({ ...l })), bodyUrl: bodyUrl! }); successImpact(); setToast('Look A guardado: cambia prendas y compáralo') }
              }}><Copy size={22} /></Tile>
              <Tile label="Cambiar mi foto" onClick={() => { setBodyUrl(null); setBodyDim(null); setStep('photo'); setLayers([]); setShowControls(false) }}><Camera size={22} /></Tile>
            </Section>

            {cur && (
              <Section title={`Prenda: ${cur.garment.name}`}>
                <Tile label={cur.locked ? 'Desbloquear' : 'Bloquear'} on={cur.locked} onClick={() => updateLayer(active, { locked: !cur.locked })}>{cur.locked ? <Lock size={22} /> : <Unlock size={22} />}</Tile>
                <Tile label="Traer delante" disabled={active >= layers.length - 1} onClick={moveLayerUp}><ChevronUp size={22} /></Tile>
                <Tile label="Enviar detrás" disabled={active <= 0} onClick={moveLayerDown}><ChevronDown size={22} /></Tile>
                <Tile label="Voltear vertical" on={cur.flipY} onClick={() => updateLayer(active, { flipY: !cur.flipY })}><FlipVertical2 size={22} /></Tile>
                <Tile label="Descargar prenda" onClick={() => exportSingleLayer(cur)}><Download size={22} /></Tile>
                <div className="col-span-3 flex items-center gap-3 px-1">
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Transparencia</span>
                  <input type="range" min={30} max={100} value={Math.round(cur.opacity * 100)} onChange={e => updateLayer(active, { opacity: Number(e.target.value) / 100 })} className="flex-1 accent-primary" aria-label="Transparencia de la prenda" />
                </div>
              </Section>
            )}

            {layers.length > 1 && (
              <div className="space-y-1">
                <LayersPanel
                  layers={layers} active={active} isMobile showLayers={showLayers}
                  onToggleLayers={() => setShowLayers(!showLayers)}
                  onSelect={idx => { setActive(idx); activeRef.current = idx }}
                  onToggleLock={idx => updateLayer(idx, { locked: !layers[idx].locked })}
                  onDelete={removeLayer}
                  onMoveUp={moveLayerUp} onMoveDown={moveLayerDown}
                />
              </div>
            )}


            <Section title="Looks rápidos">
              <div className="col-span-3 flex items-center justify-between">
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>¿Cuánto te gusta?</span>
                <div className="flex gap-1">
                  {[1, 2, 3, 4, 5].map(star => (
                    <button key={star} onClick={() => setSavingRating(savingRating === star ? 0 : star)} aria-label={`${star} estrellas`} className="p-0.5">
                      <Star size={20} style={{ color: star <= savingRating ? '#f59e0b' : 'var(--text-muted)', fill: star <= savingRating ? '#f59e0b' : 'none' }} />
                    </button>
                  ))}
                </div>
              </div>
              <div className="col-span-3 flex gap-1.5">
                {OCCASIONS.map(o => (
                  <button key={o.k} onClick={() => setSaveOccasion(saveOccasion === o.k ? '' : o.k)} className="flex-1 py-2 rounded-xl text-[11px] font-semibold"
                    style={{ backgroundColor: saveOccasion === o.k ? 'var(--color-primary, #111114)' : 'var(--bg-secondary, #f2f2f5)', color: saveOccasion === o.k ? 'white' : 'var(--text-secondary)' }}>{o.l}</button>
                ))}
              </div>
              <button onClick={() => { const name = lookName.trim() || `Look ${looks.length + 1}`; saveLook(name) }} disabled={layers.length === 0}
                className="col-span-3 py-3 rounded-2xl text-xs font-bold disabled:opacity-40" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', color: 'var(--text-primary)' }}>
                Guardar look rápido ({looks.length})
              </button>
              {looks.length > 0 && (
                <div className="col-span-3 flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: 'none' }}>
                  {looks.map(p => (
                    <div key={p.id} className="shrink-0 w-16 text-center">
                      <button onClick={() => { loadLook(p); setShowControls(false) }} aria-label={`Cargar ${p.name}`} className="w-16 h-20 rounded-xl overflow-hidden block" style={{ border: '1px solid var(--border-light)' }}>
                        {p.thumbnail ? <img alt="" src={p.thumbnail} className="w-full h-full object-cover" /> : <Shirt size={16} className="m-auto" />}
                      </button>
                      <p className="text-[9px] truncate mt-0.5" style={{ color: 'var(--text-muted)' }}>{p.name}</p>
                      <div className="flex justify-center gap-1 mt-0.5">
                        <button onClick={() => { const url = `${window.location.origin}/look/${p.id}`; const text = `Mira mi look "${p.name}" en EstiloVivo ${url}`; if (navigator.share) navigator.share({ title: p.name, text, url }).catch(() => {}); else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank') }} aria-label={`Compartir ${p.name}`} className="p-1"><Share2 size={12} style={{ color: 'var(--text-secondary)' }} /></button>
                        <button onClick={() => deleteLook(p.id)} aria-label={`Eliminar ${p.name}`} className="p-1"><Trash2 size={12} style={{ color: '#ef4444' }} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Section>
          </Sheet>
        )}

        {/* ── Compartir ── */}
        {showShareOptions && (
          <Sheet title="Compartir" onClose={() => setShowShareOptions(false)}>
            <Section title="">
              <Tile label="Imagen del look" onClick={() => { shareOutfit(); setShowShareOptions(false) }}><Image size={22} /></Tile>
              <Tile label="Enlace" onClick={() => { shareToSocial(); setShowShareOptions(false) }}><Link2 size={22} /></Tile>
              <Tile label="Descargar" onClick={() => { downloadImage(); setShowShareOptions(false) }}><Download size={22} /></Tile>
            </Section>
          </Sheet>
        )}

        {/* ── Guardar en tus looks ── */}
        {showNameInput && (
          <Sheet title="Guardar look" onClose={() => setShowNameInput(false)}>
            <input type="text" value={lookName} onChange={e => setLookName(e.target.value)} placeholder="Nombre del look (opcional)" autoFocus maxLength={60}
              onKeyDown={e => { if (e.key === 'Enter') { setShowNameInput(false); save(false) } }}
              className="w-full px-4 py-3 rounded-2xl text-sm" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', border: '1px solid var(--border-light)', color: 'var(--text-primary)' }} />
            <button onClick={() => { setShowNameInput(false); save(false) }} className="w-full h-12 rounded-full text-sm font-bold text-white flex items-center justify-center gap-2" style={{ backgroundColor: 'var(--color-primary, #111114)' }}>
              <Save size={18} /> Guardar en mis looks
            </button>
          </Sheet>
        )}
      </div>
    )
  }

  const SCompare = () => {
    if (!savedLook || !bodyUrl || !bodyDim) return null
    const pct = (v: number, base: number) => `${(v / (base || 1)) * 100}%`
    const renderLook = (lookLayers: Layer[], mirrorLook: boolean) => (
      <div className="flex-1 relative overflow-hidden bg-gray-100">
        <img alt="Tu foto de cuerpo entero" src={bodyUrl} className="w-full h-full object-contain pointer-events-none" draggable={false}
          style={{ transform: mirrorLook ? 'scaleX(-1)' : undefined }} />
        {lookLayers.map((l) => (
          <img alt="Prenda superpuesta" key={l.id} src={l.url} draggable={false} className="absolute pointer-events-none"
            style={{
              left: pct(l.x, bodyDim.w), top: pct(l.y, bodyDim.h),
              width: pct(l.w, bodyDim.w), height: pct(l.h, bodyDim.h),
              transform: `rotate(${l.rotation}deg) scaleX(${l.flipX ? -1 : 1}) scaleY(${l.flipY ? -1 : 1})`,
              opacity: l.opacity,
              filter: 'drop-shadow(0 2px 4px rgba(0,0,0,0.2))',
            }}
          />
        ))}
      </div>
    )
    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <div className="flex-1 flex gap-0.5 mx-3 my-2 rounded-xl overflow-hidden" style={{ border: '1px solid var(--border-light)' }}>
          {renderLook(savedLook.layers, mirror)}
          <div className="w-0.5 bg-white z-10" />
          {renderLook(layers, mirror)}
        </div>
        <div className="px-3 mb-1 flex items-center gap-2">
          <div className="flex-1 text-center text-[10px] font-medium py-1 rounded-lg" style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-light)', color: 'var(--text-secondary)' }}>Look A (guardado)</div>
          <div className="flex-1 text-center text-[10px] font-medium py-1 rounded-lg" style={{ backgroundColor: 'var(--color-primary, #111114)', border: '1px solid var(--color-primary, #111114)', color: 'white' }}>Look B (actual)</div>
        </div>
        <div className="flex gap-2 p-3 border-t" style={{ borderColor: 'var(--border-light)' }}>
          <button onClick={() => setCompareView(false)} className="flex-1 py-2.5 rounded-xl text-xs font-medium" style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-light)', color: 'var(--text-secondary)' }}>Volver</button>
          <button onClick={() => { setCompareView(false); setSavedLook(null) }} className="flex-1 py-2.5 rounded-xl text-xs font-semibold text-white" style={{ backgroundColor: 'var(--color-primary, #111114)' }}>Confirmar</button>
        </div>
      </div>
    )
  }

  const SSaving = () => (
    <div className="flex-1 flex flex-col items-center justify-center gap-4">
      <div className="w-12 h-12 rounded-full border-[3px] border-t-transparent animate-spin" style={{ borderColor: 'var(--color-primary, #111114)', borderTopColor: 'transparent' }} />
      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>Guardando...</p>
    </div>
  )

  const shareStory = async () => {
    if (!savedImage) return
    try {
      const date = new Date().toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })
      const blob = await makeLookStory(savedImage, savedName, date, themeAccent())
      const file = new File([blob], 'mi-look.png', { type: 'image/png' })
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: savedName })
      } else {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url; a.download = 'mi-look.png'
        document.body.appendChild(a); a.click(); a.remove()
        URL.revokeObjectURL(url)
        setToast('Imagen descargada: súbela a tus historias'); setTimeout(() => setToast(null), 2500)
      }
      successImpact()
    } catch (e: any) {
      if (e?.name !== 'AbortError') { errorImpact(); setToast('No se pudo preparar la imagen'); setTimeout(() => setToast(null), 2500) }
    }
  }

  const SSaved = () => (
    <div className="flex-1 overflow-y-auto flex flex-col items-center px-6 py-6 gap-5"
      style={{ background: 'radial-gradient(120% 70% at 50% 0%, color-mix(in srgb, var(--color-primary, #ff4d94) 18%, #ffffff), #ffffff)' }}>
      <ConfettiOverlay active={confetti} color={themeAccent()} onFinish={() => setConfetti(false)} />
      <p className="font-serif italic text-3xl" style={{ color: 'var(--text-primary)' }}>¡Look guardado!</p>
      {savedImage && (
        <figure className="ev-polaroid bg-white p-3 pb-4 shadow-xl w-full max-w-[280px]" style={{ borderRadius: 6 }}>
          <div className="rounded-sm overflow-hidden" style={{ backgroundColor: '#f3f3f5', aspectRatio: '3 / 4' }}>
            <img alt={`Look ${savedName}`} src={savedImage} className="w-full h-full object-contain" />
          </div>
          <figcaption className="text-center mt-3">
            <span className="block font-serif italic text-2xl leading-tight truncate" style={{ color: '#1a1a1f' }}>{savedName}</span>
            <span className="block text-[11px] mt-0.5" style={{ color: '#8a8a93' }}>{new Date().toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })}</span>
          </figcaption>
        </figure>
      )}
      <div className="w-full max-w-xs space-y-2">
        <button onClick={shareStory} className="w-full h-14 rounded-full text-sm font-bold text-white flex items-center justify-center gap-2 shadow-md" style={{ backgroundColor: 'var(--color-primary, #111114)' }}>
          <Share2 size={18} /> Compartir en historias
        </button>
        <div className="grid grid-cols-2 gap-2">
          <button onClick={() => { setStep('select'); setLayers([]); setActive(-1); setSavedImage(null) }} className="h-12 rounded-full text-xs font-bold flex items-center justify-center gap-1.5" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', color: 'var(--text-primary)' }}>
            <Plus size={16} /> Nuevo look
          </button>
          <button onClick={onClose} className="h-12 rounded-full text-xs font-bold flex items-center justify-center gap-1.5" style={{ backgroundColor: 'var(--bg-secondary, #f2f2f5)', color: 'var(--text-primary)' }}>
            <X size={16} /> Cerrar
          </button>
        </div>
      </div>
    </div>
  )

  const titles: Record<string, string> = { guide: 'Probador virtual', photo: 'Subir foto', select: 'Elegir prendas', tryon: 'Ajustar', saving: 'Guardando...', saved: 'Listo' }

  return (
    <div className="fixed inset-0 z-[200] flex flex-col bg-white">
      <div className="flex items-center justify-between px-4 py-3 border-b shrink-0 bg-white" style={{ borderColor: 'var(--border-light)' }}>
        <button onClick={onClose} className="p-1 rounded-lg"><X size={20} style={{ color: 'var(--text-primary)' }} /></button>
        <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{titles[step]}</h2>
        <div className="w-8" />
      </div>
      {step === 'guide' && SGuide()}
      {step === 'photo' && SPhoto()}
      {step === 'select' && SSelect()}
      {step === 'tryon' && !compareView && STryon()}
      {step === 'tryon' && compareView && SCompare()}
      {step === 'saving' && SSaving()}
      {step === 'saved' && SSaved()}
      {retouch && (
        <React.Suspense fallback={null}>
          <GarmentRetouch source={retouch.source} cutout={retouch.cutout} onCancel={() => setRetouch(null)} onDone={({ tight }) => applyRetouch(tight)} />
        </React.Suspense>
      )}
      {toast && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl text-xs font-medium text-white z-[210] shadow-lg" style={{ backgroundColor: 'var(--color-primary, #111114)' }}>
          {toast}
        </div>
      )}
      {ideasFor && (
        <OutfitIdeasModal
          garmentId={ideasFor}
          onClose={() => setIdeasFor(null)}
          onOpenProfile={(id) => { setIdeasFor(null); onClose(); window.dispatchEvent(new CustomEvent('navigateTo', { detail: { tab: 'userProfile', extra: id } })) }}
        />
      )}
      {previewLook && (
        <div className="fixed inset-0 z-[210] flex items-center justify-center bg-black/60" onClick={() => { setPreviewLook(null); setLongPressId(null) }}>
          <div className="rounded-xl overflow-hidden shadow-2xl" style={{ border: '2px solid var(--color-primary, #111114)' }}>
            <img alt="Vista previa del look" src={previewLook.thumbnail} className="w-40 h-56 object-cover" />
          </div>
          <p className="absolute bottom-10 text-white text-xs font-medium">{previewLook.name}</p>
        </div>
      )}
    </div>
  )
}
