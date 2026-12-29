import { defineConfig } from 'tsup'

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/entrypoints/scheduler.ts', 'src/entrypoints/worker.ts'],
    format: ['esm'],
    target: 'es2022',
    noExternal: [/^@shadowob\//],
    clean: true,
  },
])
