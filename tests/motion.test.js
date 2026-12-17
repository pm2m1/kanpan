const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, tone } = require('../web/motion.js');

test('3 Hz remains 3 Hz, while taking magnitude produces a false 6 Hz peak', () => {
  const input = tone(3);
  assert.equal(analyze(input).peak, 3);
  assert.ok(analyze(input).share < 0.001);
  assert.equal(analyze(input.map(p => ({ ...p, x: Math.abs(p.x) }))).peak, 6);
});
test('8 Hz stays inside the selected band under a fixed rotation and offset', () => {
  const result = analyze(tone(8).map(p => ({...p, x: 0.6*p.x, y: 0.8*p.x, z: 9.8})));
  assert.equal(result.peak, 8);
  assert.ok(result.share > 0.999);
  assert.ok(Math.abs(result.rms - Math.SQRT1_2) < 1e-6);
});
test('timestamp jitter retains an 8 Hz peak', () => {
  const data = Array.from({length:241}, (_,i) => {
    const t = i*1000/60 + (i%2)*3;
    return {t,x:0,y:Math.cos(2*Math.PI*8*t/1000),z:0};
  });
  assert.equal(analyze(data).peak, 8);
});
test('rejects short, empty and constant input', () => {
  for (const input of [[],tone(3).slice(0,180),tone(0)]) assert.equal(analyze(input).status,'unknown');
});
test('rejects gaps, slow streams and invalid axis values', () => {
  for (const input of [
    tone(3).filter((_,i)=>i<25 || i>32),
    tone(3).filter((_,i)=>i%2===0),
    tone(3).map(p=>({...p,z:null})),
    tone(3).map(p=>({...p,y:NaN})),
    tone(3).reverse()
  ]) assert.equal(analyze(input).status,'unknown');
});
