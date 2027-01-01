import assert from 'node:assert/strict'
import test from 'node:test'
import { localProductServerConfig } from './local-product-proxy.mjs'

const approved = { command: 'serve', mode: 'local-product', isPreview: false, nodeEnv: 'development' }
const config = localProductServerConfig(approved)
const [plugin] = config.plugins

test('proxy is opt-in, fixed loopback and disabled for preview/build/production', () => {
  assert.deepEqual(localProductServerConfig({ ...approved, mode: 'development' }), {})
  assert.throws(() => localProductServerConfig({ ...approved, command: 'build' }))
  assert.throws(() => localProductServerConfig({ ...approved, isPreview: true }))
  assert.throws(() => localProductServerConfig({ ...approved, nodeEnv: 'production' }))
  assert.equal(config.server.cors, false)
  assert.equal(config.server.strictPort, true)
  assert.equal(Object.values(config.server.proxy).length, 6)
  assert.ok(Object.values(config.server.proxy).every((value) => value.target === 'http://127.0.0.1:5050' && value.changeOrigin === false && value.ws === false))
  assert.doesNotThrow(() => plugin.configResolved(config))
  for (const change of [{ host: '0.0.0.0' }, { port: 5174 }, { strictPort: false }, { https: {} }]) {
    assert.throws(() => plugin.configResolved({ server: { ...config.server, ...change } }))
  }
})

let middleware
plugin.configureServer({ middlewares: { use(fn) { middleware = fn } } })
function invoke(url, { address = '127.0.0.1', headers = {}, method = 'GET' } = {}) {
  const request = { url, method, socket: { remoteAddress: address }, headers: { host: '127.0.0.1:5173', ...headers } }
  const response = { statusCode: null, setHeader() {}, end() {} }
  let next = false
  middleware(request, response, () => { next = true })
  return { next, status: response.statusCode, headers: request.headers }
}

test('proxy allows canonical product paths and preserves supplied auth context', () => {
  const headers = { origin: 'http://127.0.0.1:5173', authorization: 'Bearer test-only', 'sec-fetch-site': 'same-origin' }
  const result = invoke('/workspaces/workspace-a/products?limit=50', { headers })
  assert.deepEqual(result, { next: true, status: null, headers: { host: '127.0.0.1:5173', ...headers } })
  assert.equal(invoke('/workspaces/a%3Ab/products/bad-id').next, true)
  assert.equal(invoke('/workspaces/workspace-a/products/item').next, true)
  assert.equal(invoke('/workspaces/workspace-a/store-profile').next, true)
  assert.equal(invoke('/src/App.jsx').next, true)
})

test('proxy rejects unrelated routes, encoded path escapes and nonlocal origins/hosts', () => {
  for (const path of ['/workspaces/a/campaigns', '/workspaces/a/store-profile/id', '/workspaces/%2e%2e/store-profile', '/workspaces/a/products/id/extras', '/workspaces/%2e%2e/products', '/workspaces/a/products/x%2Fy', '/workspaces/a/products/x%5Cy', '/workspaces/a/products/%zz']) {
    assert.equal(invoke(path).status, 404, path)
  }
  const path = '/workspaces/a/products'
  assert.equal(invoke(path, { address: '192.0.2.1' }).status, 403)
  assert.equal(invoke(path, { headers: { host: 'example.test:5173' } }).status, 403)
  assert.equal(invoke(path, { headers: { origin: 'http://127.0.0.1:9999' } }).status, 403)
  assert.equal(invoke(path, { headers: { 'sec-fetch-site': 'cross-site' } }).status, 403)
})

test('asset proxy exposes exactly collection GET/POST and detail GET/PUT', () => {
  assert.equal(invoke('/workspaces/a/assets?limit=50').next, true)
  assert.equal(invoke('/workspaces/a/assets', { method: 'POST' }).next, true)
  assert.equal(invoke('/workspaces/a/assets/id').next, true)
  assert.equal(invoke('/workspaces/a/assets/id', { method: 'PUT' }).next, true)
  assert.equal(invoke('/workspaces/a/assets', { method: 'PUT' }).status, 405)
  for (const method of ['PATCH', 'DELETE', 'HEAD']) assert.equal(invoke('/workspaces/a/assets/id', { method }).status, 405)
  assert.equal(invoke('/workspaces/a/assets/id', { method: 'POST' }).status, 405)
  assert.equal(invoke('/workspaces/a/assets/id/link-product', { method: 'POST' }).status, 404)
  assert.equal(invoke('/workspaces/a/assets/id%2Fapprove').status, 404)
  assert.equal(invoke('/workspaces/a/assets', { headers: { origin: 'https://unknown.invalid' } }).status, 403)
})

test('strategy proxy accepts only exact lifecycle paths/methods, never injects identity', () => {
  const root = '/workspaces/a/store-strategic-plans'
  assert.equal(invoke(root, { method: 'POST' }).next, true)
  assert.equal(invoke(root + '/latest?projection=approved').next, true)
  assert.equal(invoke(root + '/plan?projection=review').next, true)
  for (const action of ['review', 'approve']) {
    assert.equal(invoke(root + '/plan/' + action, { method: 'POST' }).next, true)
    assert.equal(invoke(root + '/plan/' + action).status, 405)
  }
  assert.equal(invoke(root).status, 405)
  assert.equal(invoke(root + '/latest', { method: 'POST' }).status, 405)
  for (const path of ['/latest/approve', '/plan/publish', '/x%2Fy/approve', '/%2e%2e/review']) {
    assert.equal(invoke(root + path, { method: 'POST' }).status, 404)
  }
  assert.deepEqual(invoke(root, { method: 'POST' }).headers, { host: '127.0.0.1:5173' })
})

 test('DataSource proxy allows only accepted five operations and preserves scope', () => {
  const path = '/workspaces/a/data-sources'
  for (const method of ['GET','POST']) assert.equal(invoke(path,{method}).next,true)
  for (const method of ['GET','PATCH','DELETE']) assert.equal(invoke(path+'/id',{method}).next,true)
  for (const method of ['PUT','HEAD','DELETE','PATCH']) assert.equal(invoke(path,{method}).status,405)
  for (const method of ['PUT','HEAD','POST']) assert.equal(invoke(path+'/id',{method}).status,405)
  for (const suffix of ['/id/sync','/id%2Fscan','/%2e%2e']) assert.equal(invoke(path+suffix).status,404)
  assert.equal(invoke('/workspaces/a/channel-connections/id/sync').status,404)
  assert.equal(invoke(path,{headers:{origin:'https://foreign.invalid'}}).status,403)
  assert.deepEqual(invoke(path,{method:'POST'}).headers,{host:'127.0.0.1:5173'})
})

test('ChannelConnection proxy permits exactly six operations, not provider or aliased preparation routes',()=>{
  const root='/workspaces/workspace-a/channel-connections'
  for(const method of ['GET','POST']) assert.equal(invoke(root,{method}).next,true)
  for(const method of ['GET','PATCH','DELETE']) assert.equal(invoke(root+'/channel-id',{method}).next,true)
  assert.equal(invoke(root+'/confirmations',{method:'POST'}).next,true)
  for(const method of ['PUT','DELETE','PATCH','HEAD']) assert.equal(invoke(root,{method}).status,405)
  for(const method of ['GET','PATCH','DELETE','PUT','HEAD']) assert.equal(invoke(root+'/confirmations',{method}).status,405)
  for(const suffix of ['/id/connect','/id/credentials','/id%2Fsync','/%63onfirmations','/%2e%2e','/%','/%GG','/%C0%AF']) assert.equal(invoke(root+suffix,{method:'POST'}).status,404)
  assert.equal(invoke(root,{headers:{origin:'https://foreign.invalid'}}).status,403)
  assert.deepEqual(invoke(root+'/confirmations',{method:'POST'}).headers,{host:'127.0.0.1:5173'})
})
