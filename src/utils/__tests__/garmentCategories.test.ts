import { describe, expect, it } from 'vitest'
import { categoryOf, GARMENT_CATEGORIES } from '../garmentCategories'

describe('garmentCategories', () => {
  it('tiene las mismas 9 categorías que el armario de la app', () => {
    expect(GARMENT_CATEGORIES.map(c => c.label)).toEqual(['Tops', 'Bottoms', 'Zapatos', 'Abrigos', 'Accesorios', 'Vestidos', 'Conjuntos', 'Traje de baño', 'Ropa deportiva'])
  })

  it('reconoce los tipos antiguos escritos a mano', () => {
    expect(categoryOf('set')).toBe('set')
    expect(categoryOf('Conjunto de punto')).toBe('set')
    expect(categoryOf('Camiseta')).toBe('top')
    expect(categoryOf('pantalón')).toBe('bottom')
    expect(categoryOf('Traje de baño')).toBe('swimwear')
    expect(categoryOf('outer')).toBe('outerwear')
    expect(categoryOf('')).toBe('top')
  })
})
