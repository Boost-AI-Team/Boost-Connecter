import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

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

test('desktop client shell overlay hosts the floating send-file window with picker and drag-and-drop', async () => {
  let loaded
  globalThis.window = {
    __ModuleLoader__: { load(definition) { loaded = definition } },
    localStorage: { getItem() { return null }, setItem() {} },
  }
  await import('../client.js?floating-window-test')
  const initial = [null, '', Date.now(), null, false, false, '']
  let hookIndex = 0
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } } },
    useState() { const value = initial[hookIndex++]; return [value, () => {}] },
    useEffect() {}, useCallback(fn) { return fn }, useRef(value) { return { current: value } },
  }
  const mod = loaded.factory(name => name === 'react' ? React : { createPortal() {} })
  const registered = new Map()
  mod.apply({
    slots: {
      inject(name, callback) { callback() },
      register(options, component) { registered.set(options.name, { options, component }); return () => {} },
    },
  })
  hookIndex = 0
  const tree = registered.get('shell.overlay').component()
  const seenTypes = []
  const walk = node => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node.type === 'function') seenTypes.push(node.type.name)
    if (node.props) walk(node.props.children)
  }
  walk(tree)
  assert.ok(seenTypes.includes('FileDropWidget'), 'shell.overlay must render the floating window even with no pending alert')

  // The floating window's interactive surface and bridge calls are part of the bundle.
  const source = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /className: 'bc-fw-drop'/)
  assert.match(source, /把文件拖到这里/)
  assert.match(source, /'选择文件'/)
  assert.match(source, /type: 'file', multiple: true/)
  assert.match(source, /webkitGetAsEntry/)
  assert.match(source, /\/file-offer\/upload\?name=/)
  assert.match(source, /\/file-offer\/outgoing/)
  assert.match(source, /xhr\.upload\.onprogress/)
  assert.match(source, /onDragEnter, onDragOver, onDragLeave, onDrop/)
  // v2.2: explicit target phone, live transfer percentage/speed, receiving section.
  assert.match(source, /bc\.fileWidget\.deviceId/)
  assert.match(source, /&deviceId=/)
  assert.match(source, /function formatSpeed\(/)
  assert.match(source, /正在传输 · /)
  assert.match(source, /'来自手机的传输'/)
})
