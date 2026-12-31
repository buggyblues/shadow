export function cloudUsers(...groups: string[]) {
  return new Set(groups.flatMap((group) => group.split(',').map((id) => id.trim())).filter(Boolean))
}
