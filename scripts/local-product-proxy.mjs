/**
 * Owner-approved local Product Catalog entry point.
 * No identity injection, CORS expansion, public listener, or production proxy.
 */
export const LOCAL_PRODUCT_MODE = 'local-product'
const host = '127.0.0.1'
const port = 5173
const origin = `http://${host}:${port}`
const backend = 'http://127.0.0.1:5050'
const productRoute = '^/workspaces/[^/?#]+/products(?:/[^/?#]+)?(?:\\?.*)?$'
const storeProfileRoute = '^/workspaces/[^/?#]+/store-profile(?:\\?.*)?$'
const assetRoute = String.raw`^/workspaces/[^/?#]+/assets(?:/[^/?#]+)?(?:\?.*)?$`
const assetsRoute = new RegExp(assetRoute)
const route = new RegExp(productRoute)
const storeRoute = new RegExp(storeProfileRoute)

function safeSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw)
    return decoded !== '.' && decoded !== '..' && !/[\\/\\\\?#\u0000-\u001f\u007f]/.test(decoded)
  } catch {
    return false
  }
}

function safeProductPath(url) {
  if (!route.test(url) && !storeRoute.test(url) && !assetsRoute.test(url)) return false
  const [, , workspace, , productId] = url.split('?')[0].split('/')
  return safeSegment(workspace) && (productId === undefined || safeSegment(productId))
}

function reject(res, status) {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end('Local Product proxy request rejected.')
}

export function localProductServerConfig({ command, mode, isPreview, nodeEnv }) {
  if (mode !== LOCAL_PRODUCT_MODE) return {}
  if (command !== 'serve' || isPreview || nodeEnv === 'production') {
    throw new Error('local-product is an opt-in development server mode only.')
  }
  return {
    server: {
      host,
      port,
      strictPort: true,
      cors: false,
      proxy: {
        [storeProfileRoute]: { target: backend, changeOrigin: false, ws: false },
        [assetRoute]: { target: backend, changeOrigin: false, ws: false },
        [productRoute]: {
          target: backend,
          changeOrigin: false,
          ws: false,
        },
      },
    },
    plugins: [{
      name: 'nashir-local-product-boundary',
      configResolved(config) {
        if (config.server.host !== host || config.server.port !== port || !config.server.strictPort || config.server.https) {
          throw new Error('local-product must use the fixed loopback HTTP entry point.')
        }
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = req.url ?? ''
          if (!url.startsWith('/workspaces/')) return next()
          if (req.socket.remoteAddress !== host ||
              req.headers.host !== `${host}:${port}` ||
              (req.headers.origin && req.headers.origin !== origin) ||
              (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
            return reject(res, 403)
          }
          if (!safeProductPath(url)) return reject(res, 404)
          if (assetsRoute.test(url)) {
            const detail = url.split('?')[0].split('/').length === 5
            const methods = detail ? ['GET', 'PUT'] : ['GET', 'POST']
            if (!methods.includes(req.method)) return reject(res, 405)
          }
          next()
        })
      },
    }],
  }
}
