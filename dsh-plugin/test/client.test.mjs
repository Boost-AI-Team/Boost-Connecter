import test from 'node:test'
import assert from 'node:assert/strict'

test('desktop client bundle registers the Settings page and its icon, not a sidebar action', async () => {
  let loaded
  globalThis.window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
  await import('../client.js')
  assert.equal(loaded.id, 'boost-connecter')
  let hookIndex = 0
  const initial = ['devices', [], false, '', '', null, Date.now(), [], false, '', null, false, false, '', '', null]
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } } },
    useState() { const value = initial[hookIndex++]; return [value, () => {}] },
    useEffect() {}, useCallback(fn) { return fn }, useRef(value) { return { current: value } },
  }
  const mod = loaded.factory(name => name === 'react' ? React : { createPortal() {} })
  assert.deepEqual(mod.inject, ['slots'])
  const registered = new Map()
  const ctx = {
    slots: {
      inject(name, callback) { callback() },
      register(options, component) { registered.set(options.name, { options, component }); return () => {} },
    },
  }
  mod.apply(ctx)
  assert.deepEqual([...registered.keys()].sort(), ['settings.section', 'settings.section.icon', 'shell.overlay'])
  assert.equal(registered.get('settings.section').options.id, 'boost-connecter')
  assert.equal(registered.get('settings.section').options.label, 'Boost Connecter')
  assert.equal(typeof registered.get('settings.section').component, 'function')
  assert.equal(registered.get('settings.section.icon').options.id, 'boost-connecter')
  assert.equal(typeof registered.get('settings.section.icon').component, 'function')
  assert.equal(registered.has('sidebar.footer.action'), false)
  hookIndex = 0
  const tree = registered.get('settings.section').component()
  const text = []
  const walk = node => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') { text.push(String(node)); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.props) walk(node.props.children)
  }
  walk(tree)
  const joined = text.join('')
  assert.match(joined, /Boost Connecter/)
  assert.match(joined, /已配对设备/)
  assert.match(joined, /还没有配对设备/)
  assert.equal(joined.includes('手机审批'), true)
  assert.equal(typeof registered.get('settings.section.icon').component({ size: 16 }), 'object')
})
