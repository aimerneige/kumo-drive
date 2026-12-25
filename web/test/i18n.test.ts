import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fallbackChain, negotiate, pickLocalized } from '../src/i18n/core.ts'

const have = ['en', 'ja', 'zh-CN']

test('negotiation prefers exact, then script, then language', () => {
  assert.equal(negotiate(['ja-JP', 'en'], have), 'ja')
  assert.equal(negotiate(['zh'], have), 'zh-CN')
  assert.equal(negotiate(['zh-TW'], have), 'zh-CN')
  assert.equal(negotiate(['zh-HK'], [...have, 'zh-TW']), 'zh-TW')
  assert.equal(negotiate(['zh-Hans-SG'], [...have, 'zh-TW']), 'zh-CN')
  assert.equal(negotiate(['fr', 'ja'], have), 'ja')
  assert.equal(negotiate(['EN-us'], have), 'en')
  assert.equal(negotiate(['fr', 'not a tag!'], have), null)
})

test('fallback chain ends at the source language and survives loops', () => {
  const r = { en: { nativeName: '' }, 'zh-CN': { nativeName: '' }, 'zh-TW': { nativeName: '', fallback: 'zh-CN' }, a: { nativeName: '', fallback: 'b' }, b: { nativeName: '', fallback: 'a' } }
  assert.deepEqual(fallbackChain('zh-TW', r), ['zh-TW', 'zh-CN', 'en'])
  assert.deepEqual(fallbackChain('en', r), ['en'])
  assert.deepEqual(fallbackChain('a', r), ['a', 'b', 'en'])
})

test('administrator text falls back to the site default', () => {
  const m = { en: 'Drive', ja: 'ドライブ' }
  assert.equal(pickLocalized(m, ['ja', 'en'], 'en'), 'ドライブ')
  assert.equal(pickLocalized(m, ['zh-CN', 'en'], 'ja'), 'ドライブ')
  assert.equal(pickLocalized(m, ['en'], 'ja'), 'Drive')
  assert.equal(pickLocalized({ 'zh-CN': '云' }, ['en'], 'ja'), '云')
  assert.equal(pickLocalized({}, ['en'], 'en'), '')
})
