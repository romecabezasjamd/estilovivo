// Categorías de prenda: las mismas que el armario de la app Android (WardrobeCatalog.kt).
// El servidor guarda texto libre (datos antiguos: «camiseta», «outer»…), así que se normaliza igual para filtrar.

export const ALL = 'all'

export const GARMENT_CATEGORIES: { id: string; label: string }[] = [
  { id: 'top', label: 'Tops' },
  { id: 'bottom', label: 'Bottoms' },
  { id: 'shoes', label: 'Zapatos' },
  { id: 'outerwear', label: 'Abrigos' },
  { id: 'accessories', label: 'Accesorios' },
  { id: 'dress', label: 'Vestidos' },
  { id: 'set', label: 'Conjuntos' },
  { id: 'swimwear', label: 'Traje de baño' },
  { id: 'activewear', label: 'Ropa deportiva' },
]

const SHOES = /shoe|zapat|bota|sandal|boot|sneaker/
const DRESS = /dress|vestido|enterizo|\bmono\b/
const OUTER = /outer|chaqueta|abrigo|saco|jacket|coat|blazer|cazadora/
const ACC = /accesorio|\bacc\b|sombrero|gorra|bolso|gafas|collar|cinturon|bufanda/
const SWIM = /bano|swim|bikini/
const SET = /conjunto|\bset\b/
const ACTIVE = /deport|sport|activ|legging/
const BOTTOM = /\bbottom|pantal|falda|short|jean|trouser|vaquero/
const TOP = /\btop|camis|blusa|shirt|polo|sweater|jersey|sudadera/

/** Minúsculas y sin tildes. */
export const fold = (s: string) => s.trim().toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '')

/** Categoría canónica de una prenda (para filtrar y contar igual en la web y en la app). */
export function categoryOf(type?: string | null): string {
  const t = fold(type || '')
  if (!t) return 'top'
  if (GARMENT_CATEGORIES.some(c => c.id === t)) return t
  if (SWIM.test(t)) return 'swimwear'
  if (SHOES.test(t)) return 'shoes'
  if (DRESS.test(t)) return 'dress'
  if (OUTER.test(t)) return 'outerwear'
  if (ACC.test(t)) return 'accessories'
  if (SET.test(t)) return 'set'
  if (ACTIVE.test(t)) return 'activewear'
  if (BOTTOM.test(t)) return 'bottom'
  if (TOP.test(t)) return 'top'
  return 'top'
}

export const categoryLabel = (id: string) => GARMENT_CATEGORIES.find(c => c.id === id)?.label || 'Todo'
