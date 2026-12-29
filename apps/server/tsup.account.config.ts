import { defineConfig } from 'tsup'
export default defineConfig({
  entry: ['src/platform-api.ts', 'src/entrypoints/scheduler.ts'],
  format: ['esm'],
  target: 'es2022',
  splitting: false,
  noExternal: [/^@shadowob\//],
})
