import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import Live from '../web/live-model.js';
import Knock from '../web/knock.js';
import Sim from '../web/knock-sim.js';
import Storage from '../web/storage.js';

test('a synthetic triple knock only previews, without a send, queued timer or outbox write', async () => {
  const nodes = new Map();
  function querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      dataset:{}, querySelector, addEventListener(key, listener){this[key] = listener;}
    });
    return nodes.get(selector);
  }
  const rider = Live.createLive({sessionId:'test',riderToken:'fictional',deadline:120000,serverNow:0},0,'/api');
  const document = {querySelector,addEventListener(){}};
  const emitted = [];
  class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } }
  const window = {
    dispatchEvent(e){ emitted.push(e.type); return true; },
    isSecureContext:true, DeviceMotionEvent:{}, kanpanLive:Live, kanpanKnock:Knock, kanpanStorage:Storage,
    addEventListener(k,fn){this[k]=fn;}, removeEventListener(k){delete this[k];}
  };
  const effects = [];
  const localStorage = {getItem:()=>Live.serialize(rider), setItem:()=>effects.push('save')};
  runInNewContext(readFileSync(new URL('../web/live-ui.js',import.meta.url),'utf8'), {
    window,document,localStorage,navigator:{onLine:true},clearTimeout,CustomEvent,
    setTimeout:()=>effects.push('timer'), fetch:()=>effects.push('send')
  });
  window.kanpanLiveUI.init();
  const toggle = querySelector('[data-glove-toggle]');
  toggle.checked = true;
  await toggle.change({target:toggle});
  const scene = Sim.scenarios.knocks3(1,'dev');
  for(const a of scene.samples) {
    if (!window.devicemotion) break;
    window.devicemotion({timeStamp:a.t, accelerationIncludingGravity:a});
  }
  assert.match(querySelector('[data-l-note]').textContent,/Nothing sent/);
  assert.equal(toggle.checked,false);
  assert.equal(window.devicemotion,undefined);
  assert.deepEqual(effects,[]);
  // The pattern asks for an on-screen confirmation; it never creates a check-in.
  assert.ok(emitted.includes('kanpan:glove-pattern'));
  assert.ok(!emitted.includes('kanpan:rider'), 'no rider state change from knocks');
});
