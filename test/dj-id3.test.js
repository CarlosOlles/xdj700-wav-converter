import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDjId3Frame, verifyDjAudioFidelity, hasDjAnalysis } from '../src/dj-id3.js';
import { wav, put } from './fixtures.js';

const source = { encoding: 'IEEE float', bitDepth: 32, containerBits: 32, sampleRate: 44100, channels: 2, frames: 44100 };
const target = { ...source, encoding: 'integer PCM', bitDepth: 24, containerBits: 24 };
const geob = (name, data) => Buffer.concat([Buffer.from(`\0application/octet-stream\0\0${name}\0`, 'latin1'), data]);
const frame = (id, data) => { const h = Buffer.alloc(10); h.write(id); h.writeUInt32BE(data.length, 4); return Buffer.concat([h, data]); };
function tag(frames) { const b = Buffer.concat(frames), h = Buffer.from('49443303000000000000', 'hex'); for(let i=0;i<4;i++)h[9-i]=(b.length >>> (i*7))&127; return Buffer.concat([h,b]); }
function markerEntries(entries) {
  const data = Buffer.concat([Buffer.from([1,1]), ...entries.map(([name,b]) => { const n=Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([Buffer.from(`${name}\0`),n,b]); }), Buffer.from([0])]);
  return Buffer.concat([Buffer.from([1,1]),Buffer.from(data.toString('base64').replace(/=/g,'A')),Buffer.alloc(470 - 2 - Math.ceil(data.length / 3)*4)]);
}
function markers() {
  const b = Buffer.alloc(318); b.writeUInt16BE(0x0205);b.writeUInt32BE(14,2);
  for(let i=0;i<14;i++){ const o=6+i*22;b.fill(0x7f,o,o+10);b.set([0,127,127,127,127,127],o+10);b[o+20]=i<5?0:3; }
  b[6]=0;b.fill(0,7,11);b[26]=1;b.set([7,127,127,127],314);return b;
}
function grid() { const b=Buffer.alloc(15);b.writeUInt16BE(0x0100);b.writeUInt32BE(1,2);b.writeFloatBE(126,10);return b; }
function allFrames() {
  const overview=Buffer.alloc(3842,1);overview[1]=5;
  const cue=Buffer.alloc(13);cue.set([204,0,0],7);
  return [
    ['TKEY',Buffer.from('\0Dm')], ['TBPM',Buffer.from('\x00126')], ['TXXX',Buffer.from('\0SERATO_PLAYCOUNT\x001\0')],
    ['RVAD',Buffer.from('00100000000000000000','hex')],
    ['GEOB',geob('Serato Overview',overview)], ['GEOB',geob('Serato Analysis',Buffer.from([2,1]))],
    ['GEOB',geob('Serato Autotags',Buffer.from('\x01\x01126.00\0-1.039\x000.000\0'))],
    ['GEOB',geob('Serato Markers_',markers())],
    ['GEOB',geob('Serato Markers2',markerEntries([['COLOR',Buffer.from([0,255,255,255])],['CUE',cue],['BPMLOCK',Buffer.from([0])]]))],
    ['GEOB',geob('Serato BeatGrid',grid())],
  ];
}

test('observed DJ profile validates all ten frame types without changing bytes',()=>{
  for(const [id,b] of allFrames()){const before=Buffer.from(b);assert.equal(validateDjId3Frame(id,b,3,source,target),true,id);assert.deepEqual(b,before);}
  assert.equal(hasDjAnalysis([{id:'id3 ',data:tag(allFrames().map(([id,b])=>frame(id,b)))}]),true);
  assert.equal(hasDjAnalysis([{id:'id3 ',data:tag([frame('TKEY',Buffer.from('\0Dm'))])}]),false);
  assert.equal(validateDjId3Frame('TIT2',Buffer.from('\0Title'),3,source,target),false);
});

test('DJ schema rejects unknown descriptors, malformed data, flags and transformations',()=>{
  const bad=[['TKEY',Buffer.from('\0wrong')],['TBPM',Buffer.from('\0NaN')],['TXXX',Buffer.from('\0PRIVATE\0x')],['RVAD',Buffer.from('00100001000000000000','hex')],['GEOB',geob('Private object',Buffer.from([1,1]))],['GEOB',geob('Serato Analysis',Buffer.from([2,2]))],['GEOB',geob('Serato Overview',Buffer.from([1,5,1]))],['GEOB',geob('Serato Autotags',Buffer.from('\x01\x01126.00\0NaN\x000.000\0'))]];
  for(const [id,b] of bad)assert.throws(()=>validateDjId3Frame(id,b,3,source,target),/Metadata preservation failed/);
  for(const t of [{...target,sampleRate:48000},{...target,frames:44101},{...target,channels:1},{...target,bitDepth:16}]) assert.throws(()=>validateDjId3Frame('GEOB',geob('Serato Analysis',Buffer.from([2,1])),3,source,t),/unchanged|float32/);
});

test('Serato marker and grid positions must refer to the unchanged audio timeline',()=>{
  const m=markers();m.set([0,0,0x7f,0x7f],7);assert.throws(()=>validateDjId3Frame('GEOB',geob('Serato Markers_',m),3,source,target),/outside/);
  const g=grid();g.writeFloatBE(2,6);assert.throws(()=>validateDjId3Frame('GEOB',geob('Serato BeatGrid',g),3,source,target),/outside/);
  const c=Buffer.alloc(13);c.writeUInt32BE(2000,2);assert.throws(()=>validateDjId3Frame('GEOB',geob('Serato Markers2',markerEntries([['CUE',c]])),3,source,target),/outside/);
  assert.throws(()=>validateDjId3Frame('GEOB',geob('Serato Markers2',markerEntries([['PRIVATE',Buffer.from([0])]])),3,source,target),/unsupported/);
});

test('analysis fidelity checks every source/output sample and rejects processing or corrupt floats',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wav-dj-'));
  try{
    const s={...source,frames:64},t={...target,frames:64};
    const a=wav({bits:32,encoding:3,frames:64}),b=wav({bits:24,frames:64});
    for(let i=0;i<128;i++){a.writeFloatLE(i%2?-.25:.25,44+i*4);b.writeIntLE(i%2?-2097152:2097152,44+i*3,3);}
    const af=put(dir,'source.wav',a),bf=put(dir,'target.wav',b);
    assert.equal(verifyDjAudioFidelity(af,bf,s,t).samples,128);
    b.writeIntLE(2097157,44,3);fs.writeFileSync(bf,b);assert.throws(()=>verifyDjAudioFidelity(af,bf,s,t),/quantization/);
    a.writeFloatLE(NaN,44);fs.writeFileSync(af,a);assert.throws(()=>verifyDjAudioFidelity(af,bf,s,t),/finite|clipp/);
    a.writeFloatLE(1.1,44);fs.writeFileSync(af,a);assert.throws(()=>verifyDjAudioFidelity(af,bf,s,t),/finite|clipp/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

function fidelityFixture(samples, outputSamples, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-dj-gain-'));
  try {
    const frames = samples.length / 2;
    const input = wav({ bits: 32, encoding: 3, frames });
    const output = wav({ bits: 24, frames });
    samples.forEach((sample, index) => input.writeFloatLE(sample, 44 + index * 4));
    outputSamples.forEach((sample, index) => output.writeIntLE(sample, 44 + index * 3, 3));
    const inputPath = put(dir, 'source.wav', input), outputPath = put(dir, 'target.wav', output);
    check(() => verifyDjAudioFidelity(inputPath, outputPath, { ...source, frames }, { ...target, frames }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('analysis fidelity rejects RMS gain change within one LSB while peak remains unchanged', () => {
  const lsb = 2 ** -23;
  const samples = Array(8192).fill(2048 * lsb), output = Array(8192).fill(2049);
  // The single larger sample fixes the peak. The other 8191 changes are each
  // one PCM24 LSB yet collectively exceed the cached gain's RMS precision.
  samples[0] = 131072 * lsb; output[0] = 131072;
  const inputEnergy = samples.reduce((sum, x) => sum + x * x, 0);
  const outputEnergy = output.reduce((sum, x) => sum + (x * lsb) ** 2, 0);
  assert.ok(10 * Math.log10(outputEnergy / inputEnergy) > 0.0005);
  assert.equal(Math.max(...samples), Math.max(...output) * lsb);
  fidelityFixture(samples, output, verify => assert.throws(verify, /cached gain changed/));
});

test('analysis fidelity rejects peak gain change within one LSB while RMS stays below threshold', () => {
  const lsb = 2 ** -23;
  const samples = Array(8192).fill(4096 * lsb), output = Array(8192).fill(4096);
  samples[0] = 8192 * lsb; output[0] = 8193;
  const inputEnergy = samples.reduce((sum, x) => sum + x * x, 0);
  const outputEnergy = output.reduce((sum, x) => sum + (x * lsb) ** 2, 0);
  assert.ok(10 * Math.log10(outputEnergy / inputEnergy) < 0.0005);
  assert.ok(20 * Math.log10(8193 / 8192) > 0.0005);
  fidelityFixture(samples, output, verify => assert.throws(verify, /cached gain changed/));
});

test('analysis fidelity rejects silent and extremely quiet cached gain baselines', () => {
  const lsb = 2 ** -23;
  for (const level of [0, 1, 2]) {
    fidelityFixture(Array(128).fill(level * lsb), Array(128).fill(level), verify => {
      assert.throws(verify, /cannot be verified for silent audio/);
    });
  }
});

test('analysis fidelity accepts nonzero quantization changes below both gain thresholds', () => {
  fidelityFixture(Array(128).fill(0.25), Array(128).fill(2097153), verify => {
    const result = verify();
    assert.equal(result.samples, 128);
    assert.equal(result.maximumError, 2 ** -23);
    assert.ok(result.rmsChangeDb > 0 && result.rmsChangeDb < 0.0005);
    assert.ok(result.peakChangeDb > 0 && result.peakChangeDb < 0.0005);
  });
});
