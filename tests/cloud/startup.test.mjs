import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SourceTextModule } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { CloudMirror } from '../../src/shared/cloud-state.ts';

const task = {
  id: 'T-1', title: 'Deferred task', status: 'done', statusText: '已完成', mode: 'readonly', cwd: '/work',
  scope: [], quotes: [], createdAt: 1, updatedAt: 1, durationMs: 1, dependsOn: [], approval: { state: 'approved' },
  ended: { outcome: 'done', at: 2 }, usage: { inputTokens: 0, outputTokens: 0, toolCalls: 0 }, detailsDeferred: true,
};
const snapshot = {
  epoch: 'runtime', seq: 1, waitMs: 0,
  events: [
    { channel: 'chat:event', data: { type: 'snapshot', state: {
      messages: [{ id: '#1', role: 'assistant', text: 'First screen chat', at: 1 }],
      header: { activity: null, showCompact: false, showNewConversation: false }, busy: false,
      model: null, thinkingLevel: null, thinkingLevels: [], notice: null,
    } } },
    { channel: 'task:event', data: { type: 'snapshot', board: { tasks: [task], questions: [], active: 0, limit: 2, autoApprove: false } } },
    { channel: 'identity:changed', data: { name: 'Cloud assistant', personality: 'Calm', workstyle: 'Plan', avatar: null } },
    { channel: 'workspace:event', data: { defaultWorkspace: '/work', recentProjects: [] } },
    { channel: 'services:event', data: { services: [] } },
  ],
};

async function until(predicate, message = 'expected UI state') {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate(), message);
}

async function start(request, cached) {
  const html = readFileSync('out/renderer/index.html', 'utf8');
  const failures = [];
  const virtual = new VirtualConsole(); virtual.on('jsdomError', error => failures.push(error.message));
  const dom = new JSDOM(html, { url: 'https://client.test/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: virtual });
  const { window } = dom;
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.HTMLElement.prototype.scrollTo = () => {};
  window.scrollTo = () => {};
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  const read = result => { const operation = { result }; queueMicrotask(() => operation.onsuccess?.()); return operation; };
  window.indexedDB = { open: () => read({ transaction: () => ({ objectStore: () => ({ get: () => read(cached), put: () => read(undefined) }) }) }) };
  window.localStorage.setItem('rally.onboarded.v1', '1');
  window.localStorage.setItem('rally.config.v1', JSON.stringify({ reduceMotion: true }));
  window.rallyConnection = {
    state: async () => ({ mode: 'cloud', platform: 'android', url: 'http://server:4711', instance: 'instance' }),
    request,
  };
  window.eval(readFileSync('out/renderer/startup.js', 'utf8'));
  const script = window.document.querySelector('script[type="module"]').getAttribute('src');
  const module = new SourceTextModule(readFileSync(resolve('out/renderer', script), 'utf8'), {
    context: dom.getInternalVMContext(), initializeImportMeta: meta => { meta.url = new URL(script, window.location.href).href; },
  });
  await module.link(() => { throw Error('Unexpected renderer import'); });
  await module.evaluate();
  return { window, failures };
}

test('cold chat paints before slow configuration reads and fetches task details only while visible', async () => {
  const calls = [];
  const polls = [];
  const detailReads = [];
  const { window, failures } = await start((route, packet) => {
    calls.push({ route, packet });
    if (route === 'events') {
      if (calls.filter(call => call.route === 'events').length === 1) return Promise.resolve(snapshot);
      return new Promise(resolve => polls.push(resolve));
    }
    if (packet.channel === 'tasks:detail') return new Promise(resolve => detailReads.push(resolve));
    if (packet.channel === 'memory:state' || packet.channel === 'models:state') return new Promise(() => {});
    return Promise.resolve(packet.channel === 'user:seen' ? null : []);
  });
  try {
    await until(() => window.document.getElementById('root').textContent.includes('First screen chat'), 'chat must not wait for memory/model configuration');
    await until(() => window.document.getElementById('startup').style.display === 'none');
    assert.equal(detailReads.length, 0);
    assert.equal(calls[0].packet.taskMode, 'summary');
    await until(() => polls.length === 1);
    assert.equal(calls.filter(call => call.route === 'events').at(-1).packet.waitMs, 25000);
    const card = [...window.document.querySelectorAll('button')].find(button => button.textContent.includes('Deferred task'));
    assert.ok(card); card.click();
    await until(() => detailReads.length === 1, 'opening a task fetches its full transcript');
    assert.match(window.document.getElementById('root').textContent, /正在加载任务详情/);
    const full = { ...task, detailsDeferred: undefined, assistantMessages: [{ id: 'assistant-1', runId: 'run', at: 1, text: 'Full transcript on demand', blocks: [{ type: 'text', text: 'Full transcript on demand' }], streaming: false }] };
    detailReads[0](full);
    await until(() => window.document.getElementById('root').textContent.includes('Full transcript on demand'), 'loaded task transcript must appear');
    polls.shift()({ epoch: 'runtime', seq: 2, waitMs: 25000, events: [{ channel: 'task:event', data: { type: 'task', task: { ...task, updatedAt: 2 } } }] });
    await until(() => detailReads.length === 2, 'a visible task stays current');
    detailReads[1](full);
    const collapse = window.document.querySelector('button[title="收起右侧栏 (Ctrl+B)"]');
    collapse.click();
    await delay(100);
    await until(() => polls.length === 1);
    polls.shift()({ epoch: 'runtime', seq: 3, waitMs: 25000, events: [{ channel: 'task:event', data: { type: 'task', task: { ...task, updatedAt: 3 } } }] });
    await delay(150);
    assert.equal(detailReads.length, 2, 'hidden task tabs must stop downloading transcripts');
    assert.deepEqual(failures, []);
  } finally { window.close(); }
});

test('partial cache shows chat while a slow server revalidates, without permitting writes', async () => {
  const mirror = new CloudMirror('http://server:4711', 'instance');
  mirror.apply(snapshot);
  mirror.remember('tasks:state', { tasks: [{ id: 'T-1', assistantMessages: [{ text: 'x'.repeat(5 * 1024 * 1024) }] }] });
  const calls = [];
  const { window, failures } = await start((route, packet) => { calls.push({ route, packet }); return new Promise(() => {}); }, mirror.encode());
  try {
    await until(() => window.document.getElementById('root').textContent.includes('First screen chat'));
    await until(() => window.document.getElementById('startup').style.display === 'none');
    await until(() => calls.some(call => call.route === 'events'));
    const poll = calls.find(call => call.route === 'events');
    assert.equal(poll.packet.epoch, '');
    assert.equal(poll.packet.seq, 0);
    await assert.rejects(window.rally.chat.send('do not send before validation'), /未连接/);
    assert.equal(calls.filter(call => call.route === 'rpc').length, 0);
    assert.deepEqual(failures, []);
  } finally { window.close(); }
});

test('foreground recovery bypasses the old-server polling delay without concurrent event requests', async () => {
  const calls = [];
  const pending = [];
  const { waitMs, ...legacySnapshot } = snapshot;
  const { window, failures } = await start((route, packet) => {
    if (route === 'events') {
      calls.push(packet);
      if (calls.length === 1) return Promise.resolve(legacySnapshot);
      return new Promise(resolve => pending.push(resolve));
    }
    return new Promise(() => {});
  });
  try {
    await until(() => window.document.getElementById('root').textContent.includes('First screen chat'));
    assert.equal(calls.length, 1);
    window.dispatchEvent(new window.Event('focus'));
    await until(() => calls.length === 2);
    window.dispatchEvent(new window.Event('focus'));
    window.dispatchEvent(new window.Event('online'));
    await delay(30);
    assert.equal(calls.length, 2);
    pending.shift()({ epoch: 'runtime', seq: 1, events: [] });
    await until(() => calls.length === 3);
    pending.shift()({ epoch: 'runtime', seq: 1, events: [] });
    await delay(150);
    assert.equal(calls.length, 3, 'a server without long polling must not cause a busy loop');
    assert.deepEqual(failures, []);
  } finally { window.close(); }
});
