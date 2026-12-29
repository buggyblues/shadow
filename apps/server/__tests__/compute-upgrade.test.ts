import { fileURLToPath } from 'node:url'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { expect, it } from 'vitest'
import { computeUpgradePlan } from '../src/db/compute-upgrade'

const files = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)),
})
const initial = files
  .slice(0, 171)
  .map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) }))
const fork = [
  { hash: files[187]!.hash, created_at: '1798412760000' },
  { hash: files[191]!.hash, created_at: '1798417410000' },
  { hash: files[209]!.hash, created_at: '1798452280000' },
]

it.each([
  1, 2, 3,
])('includes every missing migration exactly once after %i Linux migrations', (count) => {
  const rows = initial.concat(fork.slice(0, count))
  const plan = computeUpgradePlan(rows, files)
  const applied = new Set([187, 191, 209].slice(0, count))
  expect(plan.flatMap(({ file, appliedAt }) => (appliedAt ? [] : [file.hash]))).toEqual(
    files.flatMap((file, i) => (i < 171 || applied.has(i) ? [] : [file.hash])),
  )
  expect(
    plan.filter((row) => row.appliedAt !== undefined).map((row) => String(row.appliedAt)),
  ).toEqual(rows.slice(171).map((row) => row.created_at))
})

it('recognizes only the exact drive SQL used before the trailing newline fix', () => {
  const first = {
    ...fork[0]!,
    hash: '5340a2833c22f881195810f21639f172d3c75085b45a2d716406698f18ff5b33',
  }
  expect(computeUpgradePlan([...initial, first], files).find((x) => x.appliedAt)?.file).toBe(
    files[187],
  )
  expect(() =>
    computeUpgradePlan([...initial, first, { ...fork[1]!, hash: first.hash }], files),
  ).toThrow(/Unrecognized/)
})

it('rejects substituted, duplicate, incomplete and mixed migration histories before executing SQL', () => {
  const mixed = { hash: files[171]!.hash, created_at: String(files[171]!.folderMillis) }
  for (const rows of [
    [...initial.slice(1), ...fork],
    [...initial, ...fork, fork[2]!],
    [...initial, fork[0]!, fork[0]!],
    [...initial, mixed, ...fork.slice(1)],
    [...initial, fork[0]!, fork[2]!],
    [{ ...initial[0]!, hash: 'changed' }, ...initial.slice(1), ...fork],
  ])
    expect(() => computeUpgradePlan(rows, files)).toThrow(/Unrecognized/)
})
