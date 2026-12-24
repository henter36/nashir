import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { env } from 'node:process'
import { localProductServerConfig } from './scripts/local-product-proxy.mjs'

export default defineConfig((context) => {
  const local = localProductServerConfig({ ...context, nodeEnv: env.NODE_ENV })
  return {
    ...local,
    plugins: [react(), ...(local.plugins ?? [])],
  }
})
