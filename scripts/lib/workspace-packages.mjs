import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')

/** Match the first-level workspaces in pnpm-workspace.yaml. */
export function getWorkspacePackages() {
  const dirs = [
    ...['apps', 'packages'].flatMap((base) =>
      fs
        .readdirSync(path.join(root, base), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(base, entry.name)),
    ),
    'website',
  ]
  const workspaces = new Map()
  for (const dir of dirs) {
    const pkgDir = path.join(root, dir)
    const pkgJsonPath = path.join(pkgDir, 'package.json')
    if (!fs.existsSync(pkgJsonPath)) continue
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    workspaces.set(pkg.name, { dir, pkg, pkgDir, pkgJsonPath })
  }
  return workspaces
}

/** Publish only the public libraries and CLI in packages/. */
export function getPublishablePackages(workspaces = getWorkspacePackages()) {
  return [...workspaces.values()]
    .filter(({ dir, pkg }) => dir.startsWith('packages' + path.sep) && !pkg.private)
    .map(({ dir, pkg, pkgDir, pkgJsonPath }) => ({
      dir: path.basename(dir),
      name: pkg.name,
      version: pkg.version,
      pkgDir,
      pkgJsonPath,
    }))
}
