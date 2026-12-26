import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const nestedRoot = fileURLToPath(new URL('../', import.meta.url))

async function readJson (file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function exists (file) {
  try { await fs.access(file); return true } catch { return false }
}

// A Git install of the repository resolves the manifest at the repository root.
// Both the root manifest and the nested dsh-plugin manifest must be installable
// DSH bundles and stay in sync.
for (const [label, root] of [['repository root', repoRoot], ['dsh-plugin', nestedRoot]]) {
  test(`${label} declares a complete, installable DSH bundle`, async () => {
    const manifest = await readJson(path.join(root, 'package.json'))
    assert.equal(manifest.name, 'boost-connecter')
    assert.equal(manifest.private, true)
    assert.equal(manifest.type, 'module')
    assert.ok(manifest.dsh?.bundle?.patch, 'package.json must declare dsh.bundle.patch')
    const patch = path.join(root, manifest.dsh.bundle.patch)
    assert.equal(await exists(patch), true, `bundle patch ${manifest.dsh.bundle.patch} must exist`)
    const patchText = await fs.readFile(patch, 'utf8')
    assert.match(patchText, new RegExp(`name:\\s*['"]?${manifest.name}['"]?\\s*$`, 'm'))
    assert.ok(manifest.exports?.['.'], 'exports must expose the Host entry')
    for (const [key, target] of Object.entries(manifest.exports)) {
      if (key.includes('*')) continue
      assert.equal(await exists(path.join(root, target)), true, `exports["${key}"] -> ${target} must exist`)
    }
    assert.equal(await exists(path.join(root, manifest.exports['./locale/en.json']?.replace('*', 'en') ?? 'locale/en.json')), true)
    assert.equal(await exists(path.join(root, manifest.exports['./locale/zh.json']?.replace('*', 'zh') ?? 'locale/zh.json')), true)

    for (const language of ['en', 'zh']) {
      const localePath = path.join(root, 'locale', `${language}.json`)
      const locale = await readJson(localePath)
      assert.ok(locale.meta?.title, `${label} locale/${language}.json needs meta.title`)
      assert.ok(locale.meta?.description, `${label} locale/${language}.json needs meta.description`)
      assert.ok(locale.meta?.detail, `${label} locale/${language}.json needs meta.detail`)
      assert.equal(await exists(path.join(root, locale.meta.detail)), true,
        `${label} locale/${language}.json detail ${locale.meta.detail} must exist`)
    }

    assert.equal(manifest.dsh.client?.platform, 'web')
    assert.ok(manifest.dsh.client?.inject?.includes('@deepseek-ai/dsh-client-ui-settings'))
    assert.ok(manifest.engines?.dsh, 'engines.dsh must be declared')
  })
}

test('root and nested manifests describe the same plugin version and runtime', async () => {
  const root = await readJson(path.join(repoRoot, 'package.json'))
  const nested = await readJson(path.join(nestedRoot, 'package.json'))
  assert.equal(root.version, nested.version)
  assert.equal(root.dsh.client.platform, nested.dsh.client.platform)
  assert.deepEqual(root.dsh.client.inject, nested.dsh.client.inject)
  assert.deepEqual(root.engines, nested.engines)
  assert.equal(root.main, './dsh-plugin/index.js')
  assert.equal(root.exports['.'], './dsh-plugin/index.js')
  assert.equal(root.exports['./client'], './dsh-plugin/client.js')
  assert.equal(root.dsh.bundle.patch, './dsh-plugin/cordis.patch.yml')
})
