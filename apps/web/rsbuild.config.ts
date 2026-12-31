import path from 'node:path'
import { defineConfig, loadEnv } from '@rsbuild/core'
import { pluginReact } from '@rsbuild/plugin-react'

const defaultStandaloneDevApiTarget = 'http://127.0.0.1:3002'

loadEnv({ cwd: path.resolve(__dirname, '../..') })

function normalizeHttpOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const input = value.trim()
  if (!input) return null
  try {
    const url = new URL(input)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

function getDevApiTarget(): string {
  return normalizeHttpOrigin(process.env.SHADOWOB_DEV_API_BASE) ?? defaultStandaloneDevApiTarget
}

const devApiTarget = getDevApiTarget()
const googleClientId = process.env.GOOGLE_CLIENT_ID ?? ''

function getDevClientConfig():
  | { host?: string; path?: string; port?: string; protocol?: 'ws' | 'wss' }
  | undefined {
  const host = process.env.SHADOWOB_DEV_HMR_HOST?.trim()
  const path = process.env.SHADOWOB_DEV_HMR_PATH?.trim()
  const port = process.env.SHADOWOB_DEV_HMR_PORT?.trim()
  const protocolValue = process.env.SHADOWOB_DEV_HMR_PROTOCOL?.trim()
  const protocol = protocolValue === 'ws' || protocolValue === 'wss' ? protocolValue : undefined

  if (!host && !path && !port && !protocol) return undefined

  return {
    ...(host ? { host } : {}),
    ...(path ? { path } : {}),
    ...(port ? { port } : {}),
    ...(protocol ? { protocol } : {}),
  }
}

const devClientConfig = getDevClientConfig()

function handleDevProxyError(error: NodeJS.ErrnoException) {
  if (error.code === 'EPIPE' || error.code === 'ECONNRESET') {
    return
  }
  console.error('[dev proxy] request failed:', error)
}

function apiProxyOptions(options: { ws?: boolean } = {}) {
  return {
    target: devApiTarget,
    ws: options.ws,
    changeOrigin: true,
    onError: handleDevProxyError,
  }
}

export default defineConfig({
  plugins: [pluginReact()],
  source: {
    entry: {
      index: './src/main.tsx',
    },
  },
  resolve: {
    alias: {
      '@': './src',
    },
    conditionNames: ['development', 'import', 'module', 'default'],
  },
  html: {
    template: './index.html',
    title: 'Shadow',
  },
  server: {
    port: 3000,
    proxy: {
      '/api': apiProxyOptions(),
      '/desktop': apiProxyOptions(),
      '/socket.io': apiProxyOptions({ ws: true }),
      '/shadow': apiProxyOptions(),
    },
  },
  dev: {
    assetPrefix: '/app/',
    ...(devClientConfig ? { client: devClientConfig } : {}),
  },
  output: {
    assetPrefix: '/app/',
  },
  tools: {
    rspack: (config, { rspack }) => {
      config.plugins ??= []
      config.plugins.push(
        new rspack.DefinePlugin({
          'import.meta.env.VITE_SHADOW_ACCOUNT': JSON.stringify(
            process.env.VITE_SHADOW_ACCOUNT ?? 'false',
          ),
          __SHADOW_GOOGLE_CLIENT_ID__: JSON.stringify(googleClientId),
        }),
      )
      return config
    },
  },
})
