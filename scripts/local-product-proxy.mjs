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
const strategyRoute = String.raw`^/workspaces/[^/?#]+/store-strategic-plans(?:/(?:latest|[^/?#]+)(?:/(?:review|approve))?)?(?:\?.*)?$`
const dataSourceRoute = String.raw`^/workspaces/[^/?#]+/data-sources(?:/[^/?#]+)?(?:\?.*)?$`
const dataSources = new RegExp(dataSourceRoute)
const channelRoute = String.raw`^/workspaces/[^/?#]+/channel-connections(?:/[^/?#]+)?(?:\?.*)?$`
const channels = new RegExp(channelRoute)
const strategy = new RegExp(strategyRoute)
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
  if (!route.test(url) && !storeRoute.test(url) && !assetsRoute.test(url) && !strategy.test(url) && !dataSources.test(url) && !channels.test(url)) return false
  const [, , workspace, , productId] = url.split('?')[0].split('/')
  return safeSegment(workspace) && (productId === undefined || safeSegment(productId))
}

function strategyMethodStatus(url, method) {
  const [, , , , id, action] = url.split('?')[0].split('/')
  if (id === 'latest' && action) return 404
  const expectedMethod = !id || action ? 'POST' : 'GET'
  return method === expectedMethod ? null : 405
}

function assetMethodStatus(url, method) {
  const detail = url.split('?')[0].split('/').length === 5
  const methods = detail ? ['GET', 'PUT'] : ['GET', 'POST']
  return methods.includes(method) ? null : 405
}

function sourceMethodStatus(url, method) {
  const detail = url.split('?')[0].split('/').length === 5
  const methods = detail ? ['GET', 'PATCH', 'DELETE'] : ['GET', 'POST']
  return methods.includes(method) ? null : 405
}

function channelMethodStatus(url, method) {
  const [, , , , id] = url.split('?')[0].split('/')
  // Reject aliases of the reserved prepare segment, not merely arbitrary details.
  let decoded
  try { decoded = id === undefined ? undefined : decodeURIComponent(id) } catch { return 404 }
  if (decoded === 'confirmations' && id !== decoded) return 404
  if (decoded === 'confirmations') return method === 'POST' ? null : 405
  const methods = id ? ['GET', 'PATCH', 'DELETE'] : ['GET', 'POST']
  return methods.includes(method) ? null : 405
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
        [strategyRoute]: { target: backend, changeOrigin: false, ws: false },
        [assetRoute]: { target: backend, changeOrigin: false, ws: false },
        [dataSourceRoute]: { target: backend, changeOrigin: false, ws: false },
        [channelRoute]: { target: backend, changeOrigin: false, ws: false },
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
          const strategyStatus = strategy.test(url) && strategyMethodStatus(url, req.method)
          const assetStatus = assetsRoute.test(url) && assetMethodStatus(url, req.method)
          const sourceStatus = dataSources.test(url) && sourceMethodStatus(url, req.method)
          const channelStatus = channels.test(url) && channelMethodStatus(url, req.method)
          if (strategyStatus || assetStatus || sourceStatus || channelStatus) return reject(res, strategyStatus || assetStatus || sourceStatus || channelStatus)
          next()
        })
      },
    }],
  }
}
