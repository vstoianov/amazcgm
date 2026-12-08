/**
 * Node loader hooks for client.test.mjs: Zepp modules, the BLE library,
 * storage, timers and trace become in-memory mocks; extensionless relative
 * imports (the Zepp build allows them) gain '.js'.
 */
const here = new URL('./', import.meta.url)
const CLIENT_MOCKS = {
  '../lib/ble-master': 'ble-master.mjs',
  './session': 'session.mjs',
  './defer': 'defer.mjs',
  './trace': 'trace.mjs'
}

export async function resolve(spec, ctx, next) {
  if (spec.startsWith('@zos/')) return { url: new URL('zos.mjs', here).href, shortCircuit: true }
  if (ctx.parentURL && ctx.parentURL.endsWith('/shared/dexcom-client.js') && CLIENT_MOCKS[spec]) {
    return { url: new URL(CLIENT_MOCKS[spec], here).href, shortCircuit: true }
  }
  if ((spec.startsWith('./') || spec.startsWith('../')) && !/\.[mc]?js$/.test(spec)) {
    return next(spec + '.js', ctx)
  }
  return next(spec, ctx)
}
