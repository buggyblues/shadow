import { apiError } from '../../lib/api-error'

type Variant = { id: string; price: number; isActive: boolean }

// Only one unambiguous active variant at the advertised price may be
// inferred. Every other purchase must select a variant explicitly.
export function implicitSku<T extends Variant>(rows: T[], advertised: number) {
  const active = rows.filter((sku) => sku.isActive)
  const only = active[0]
  return active.length === 1 && only && only.price === advertised ? only : undefined
}

export function selectSku<T extends Variant>(rows: T[], advertised: number, id?: string | null) {
  if (!id) {
    if (!rows.length) return undefined
    const selected = implicitSku(rows, advertised)
    if (!selected) throw apiError('SKU_REQUIRED', 400)
    return selected
  }
  const sku = rows.find((item) => item.id === id && item.isActive)
  if (!sku) throw apiError('SKU_NOT_AVAILABLE', 400)
  return sku
}
