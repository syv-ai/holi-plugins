import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { mount } from '../web/app.js'

const preferences = { sources: [{ id: 'source-1', url: 'https://example.test/feed', kind: 'feed', label: 'Example', topic: 'Design' }], editionSize: 6, topics: { Design: 'normal' } }
const story = (id, title = `Story ${id}`) => ({ id: `story-${id}`, title, url: 'https://example.test/article', source: 'Example', topic: 'Design', publishedAt: null, excerpt: 'A short excerpt.' })
const snapshot = (stories = [story(1), story(2), story(3), story(4)]) => ({ preferences: { value: structuredClone(preferences), revision: 'r1' }, preferenceError: null, feedback: { dismissedArticleIds: [] }, edition: { day: new Date().toISOString().slice(0, 10), mode: 'source', generatedAt: new Date().toISOString(), stories }, run: null, agentAvailable: true, warnings: [], limits: { maxSources: 20, minEditionSize: 1, maxEditionSize: 12, sourceKinds: ['auto', 'feed', 'page'], topicPreferences: ['normal', 'less', 'hide'] }, feedbackActions: ['not-interested', 'less-topic', 'reset-dismissed'] })

function harness(initial = snapshot()) {
  const dom = new JSDOM(`<!doctype html><body>${['connection','refresh','stop','settings','notices','edition','loading','settings-dialog','preferences-form','close-settings','sources','add-source','edition-size','topics','draft-error','reload-preferences','cancel-settings','preference-error'].map(id => `<${id === 'settings-dialog' ? 'dialog' : id === 'preferences-form' ? 'form' : id === 'edition' || id === 'notices' ? 'section' : 'div'} id="${id}"></${id === 'settings-dialog' ? 'dialog' : id === 'preferences-form' ? 'form' : id === 'edition' || id === 'notices' ? 'section' : 'div'}>`).join('')}</body>`, { url: 'http://localhost' })
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {} })
  const calls = []
  let current = initial
  let failure = null
  const fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) })
    const op = url.slice('/api/'.length)
    if (failure) { const result = failure; failure = null; return { status: 409, json: async () => result } }
    if (op === 'feedback' && options.body.includes('not-interested')) {
      current = structuredClone(current)
      current.feedback.dismissedArticleIds.push(JSON.parse(options.body).articleId)
    }
    if (op === 'preferences') { current = structuredClone(current); current.preferences.value = JSON.parse(options.body).preferences; current.preferences.revision = 'r2' }
    return { status: 200, json: async () => ({ ok: true, value: current }) }
  }
  const app = mount(dom.window.document, { fetch })
  return { dom, calls, app, fail(value) { failure = value } }
}

test('finite edition shows a lead, two supporting stories and remaining stories', async () => {
  const h = harness()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.dom.window.document.querySelectorAll('.lead-layout > .story').length, 2)
  assert.equal(h.dom.window.document.querySelector('.lead h2').textContent, 'Story 1')
  assert.equal(h.dom.window.document.querySelectorAll('.rest .story').length, 1)
  assert.match(h.dom.window.document.querySelector('.edition-end').textContent, /4 stories/)
  h.app.destroy()
})

test('zero and one story editions have useful end states', async () => {
  const zero = harness(snapshot([]))
  await new Promise(resolve => setImmediate(resolve))
  assert.match(zero.dom.window.document.querySelector('.edition-end-state').textContent, /No stories remain/)
  zero.app.destroy()
  const one = harness(snapshot([story(1)]))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(one.dom.window.document.querySelectorAll('.story').length, 1)
  assert.match(one.dom.window.document.querySelector('.edition-end').textContent, /1 story/)
  one.app.destroy()
})

test('article text stays inert and article links reject unsafe schemes', async () => {
  const malicious = story(1, '<img src=x onerror=alert(1)>')
  malicious.url = 'javascript:alert(1)'
  const h = harness(snapshot([malicious]))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.dom.window.document.querySelector('img'), null)
  assert.equal(h.dom.window.document.querySelector('.lead h2 a').getAttribute('href'), null)
  assert.match(h.dom.window.document.querySelector('.lead h2').textContent, /<img/)
  h.app.destroy()
})

test('dismissal uses the revision contract and immediately removes the story', async () => {
  const h = harness()
  await new Promise(resolve => setImmediate(resolve))
  h.dom.window.document.querySelector('.lead .story-actions button').click()
  await new Promise(resolve => setImmediate(resolve))
  const call = h.calls.find(entry => entry.url.endsWith('/feedback'))
  assert.deepEqual(call.body, { revision: 'r1', articleId: 'story-1', action: 'not-interested' })
  assert.equal(h.dom.window.document.querySelector('.lead h2').textContent, 'Story 2')
  h.app.destroy()
})

test('reconnect polls status without launching a run, and failed cancellation stays visible', async () => {
  const running = snapshot()
  running.run = { state: 'running', canStop: true }
  const h = harness(running)
  await new Promise(resolve => setImmediate(resolve))
  h.fail({ ok: false, code: 'UNAVAILABLE', message: 'offline' })
  await h.app.refresh()
  const before = h.calls.length
  h.dom.window.dispatchEvent(new h.dom.window.Event('online'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.calls.length, before + 1)
  assert.equal(h.calls.at(-1).url, '/api/status')
  assert.match(h.dom.window.document.querySelector('.warning').textContent, /being refreshed/)
  h.fail({ ok: false, code: 'BUSY', message: 'run still stopping' })
  h.dom.window.document.querySelector('#stop').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(h.dom.window.document.querySelector('#notices').textContent, /Could not stop/)
  h.app.destroy()
})

test('preference conflict preserves the draft and offers a reload', async () => {
  const h = harness()
  await new Promise(resolve => setImmediate(resolve))
  h.dom.window.document.querySelector('#settings').click()
  h.dom.window.document.querySelector('#sources input').value = 'My changed label'
  h.fail({ ok: false, code: 'CONFLICT', message: 'revision changed' })
  h.dom.window.document.querySelector('#preferences-form').dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.dom.window.document.querySelector('#sources input').value, 'My changed label')
  assert.equal(h.dom.window.document.querySelector('#reload-preferences').hidden, false)
  h.app.destroy()
})
