const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const main = path.resolve(__dirname, '../electron/main.cjs');
const localRequire = createRequire(main);
const ff = (...args) => execFileSync(require('ffmpeg-static'), ['-loglevel', 'error', ...args], { windowsHide: true });
const video = file => ff('-f', 'lavfi', '-i', 'testsrc2=s=128x128:d=2', '-c:v', 'mpeg4', file);

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-test-'));
  const file = name => path.join(dir, name);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const electron = {
    app: { getPath: () => dir, on() {}, whenReady: () => ({ then() {} }) },
    protocol: { registerSchemesAsPrivileged() {} },
  };
  const disk = Object.create(fs.promises);
  const m = vm.createContext({
    require: k => k === 'fs/promises' ? disk : k === 'electron' ? electron : k === 'os' ? { tmpdir: () => dir } : localRequire(k),
    process: { on() {}, pid: process.pid }, __dirname: path.dirname(main),
    console: { ...console, error: (...args) => {
      if (args[0] !== 'optimize failed') console.error(...args);
    } }, Buffer, AbortController, setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(main, 'utf8'), m);
  const optimize = () => m.startJob('optimize', (signal, job) => m.optimizeFolder(null, dir, signal, job));
  return { m, file, dir, optimize };
}

test('first AVI thumbnail releases the folder lock for reset', { timeout: 15000 }, async t => {
  const { m, file, dir } = setup(t);
  video(file('clip.avi'));
  await Promise.all([m.videoThumb(dir, 'clip.avi', 170, { mod: 1, size: 1 }), m.clearThumbsIn(dir)]);
  assert.equal(fs.existsSync(file('.dv_thumbs')), false);
});

test('cancel before probe, then playback and optimization protect unrelated files', async t => {
  const { m, file, optimize } = setup(t);
  const input = file('clip.avi');
  video(input);
  const other = file('clip.mp4.tmp.mp4');
  ff('-f','lavfi','-i','color=s=64x64:d=1','-c:v','libx264',other);
  const original = fs.readFileSync(other);
  const pending = m.ensurePlayable(input, () => {}, 'test');
  const rejected = assert.rejects(pending);
  assert.ok(await m.cancelJob('test'));
  await rejected;
  const url = await m.ensurePlayable(input, () => {}, 'next');
  assert.match(url, /^media:/);
  assert.equal(await m.ensurePlayable(input, () => {}, 'again'), url);
  assert.ok(fs.existsSync(input));

  const result = await optimize();
  assert.ok(fs.existsSync(file('clip.mp4')));
  assert.equal(fs.existsSync(input), false);
  assert.deepEqual(fs.readFileSync(other), original);
  assert.equal(result.done, 1);
});

test('multiple tracks, audio-only and truncated videos retain their originals', async t => {
  const { file, optimize } = setup(t);
  ff('-f','lavfi','-i','color=s=64x64:d=1','-map','0:v','-map','0:v','-c:v','libx264',file('two.mkv'));
  ff('-f','lavfi','-i','sine=frequency=400:duration=1','-c:a','pcm_s16le',file('audio.mkv'));
  video(file('broken.avi'));
  fs.truncateSync(file('broken.avi'), Math.floor(fs.statSync(file('broken.avi')).size * 0.4));
  const result = await optimize();
  assert.equal(result.done, 0);
  assert.equal(result.failedFiles.length, 3);
  for (const n of ['two.mkv', 'audio.mkv', 'broken.avi']) assert.ok(fs.existsSync(file(n)));
});

test('same-name files cannot be deleted or merged from another folder', async t => {
  const { dir, m, file } = setup(t);
  const b = file('B');
  fs.mkdirSync(b);
  for (const n of ['01.png', '02.gif']) {
    fs.writeFileSync(file(n), 'A-' + n);
    fs.writeFileSync(path.join(b, n), 'B-' + n);
  }
  const items = await m.listMediaIn(dir, 170);
  await assert.rejects(m.deleteMediaIn(b, items[0]));
  await assert.rejects(m.gbzMerge(b, items, false));
  const archive = await m.gbzMerge(dir, items, false);
  assert.equal(archive.failedDeletes.length, 0);
  assert.equal(fs.existsSync(file('01.png')), false);
  const { extracted } = await m.gbzExtract(dir, archive.fileName);
  for (const n of extracted) assert.equal(fs.readFileSync(file(n),'utf8'), 'A-' + n);
  assert.equal(extracted.length, 2);
  await m.moveMedia(dir, b, (await m.listMediaIn(dir,170)).find(i => i.name === '01.png'));
  assert.equal(fs.readFileSync(path.join(b,'01.png'),'utf8'), 'B-01.png');
  assert.equal(fs.readFileSync(path.join(b,'01 (1).png'),'utf8'), 'A-01.png');
  assert.equal(fs.readFileSync(path.join(b,'02.gif'),'utf8'), 'B-02.gif');
});

test('capture collisions and invalid settings', async t => {
  const { dir, file, m } = setup(t);
  fs.writeFileSync(file('settings.json'), 'null');
  assert.equal(m.storedUiZoom(), 1);
  const first = await m.saveCapture(dir, Buffer.from('old'));
  fs.writeFileSync(file('settings.json'), '{}');
  const second = await m.saveCapture(dir, Buffer.from('new'));
  assert.notEqual(first.filePath, second.filePath);
  assert.equal(fs.readFileSync(first.filePath, 'utf8'), 'old');
  await Promise.all([m.updateSettings({ thumbSize: 240 }), m.updateSettings({ uiZoom: 1.5 })]);
  assert.equal(m.readSettings().thumbSize, 240);
  assert.equal(m.readSettings().uiZoom, 1.5);
});

test('older replacement cannot inherit an indexed thumbnail', async t => {
  const { dir, file, m } = setup(t);
  fs.writeFileSync(file('x.png'), 'original');
  const [item] = await m.listMediaIn(dir, 170);
  await m.saveThumb(dir, item.name, Buffer.from('thumb'), 170, {size:item.size, mod:item.mod});
  fs.writeFileSync(item.path, 'updated');
  fs.utimesSync(item.path, new Date(2020,0,1), new Date(2020,0,1));
  await assert.rejects(m.deleteMediaIn(dir, item));
  const hit = await m.checkThumb(dir, 170, await m.listMediaIn(dir,170));
  assert.equal(hit.ready[item.name], undefined);
});

test('external overlay close restores hidden main window once', async t => {
  const { m } = setup(t);
  let shown = 0;
  m.win = { isDestroyed:()=>false, isVisible:()=>false, show:()=>shown++, focus(){} };
  vm.runInContext('captureState.mainWin = win', m);
  const overlay = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isDestroyed: () => true, setAlwaysOnTop(){}, loadFile(){},
  });
  await m.showOverlay(overlay);
  overlay.emit('closed');
  overlay.webContents.emit('render-process-gone');
  assert.equal(shown,1);
});

test('60 video probes share a bounded scan', async t => {
  const { dir, file, m } = setup(t);
  let peak = 0, active = 0;
  for (let i = 0; i < 60; i++) fs.writeFileSync(file(i + '.avi'), '');
  m.inspect = async () => {
    peak = Math.max(++active, peak);
    await new Promise(setImmediate);
    active--;
    return { duration: 1 };
  };
  vm.runInContext('videoTools.inspect = inspect', m);
  assert.equal((await m.listMediaIn(dir, 170)).length, 60);
  assert.equal(peak, 3);
});

test('cancel a running conversion without cancelling the next request', async t => {
  const { m, file } = setup(t);
  const src = file('moving.avi');
  video(src);
  let cancelled;
  const run = m.ensurePlayable(src, () => {
    cancelled ??= m.cancelJob('active');
  }, 'active');
  await assert.rejects(run);
  assert.equal(await cancelled, true);
  assert.ok(fs.existsSync(src));
  assert.match(await m.ensurePlayable(src, () => {}, 'retry'), /^media:/);
});

test('cancel optimization immediately before publishing its result', async t => {
  const { m, file, optimize } = setup(t);
  video(file('cancel.avi'));
  vm.runInContext(`
    const transcode = videoTools.transcode;
    videoTools.transcode = async (...args) => {
      await transcode(...args);
      void cancelJob('optimize');
    };
  `, m);
  const result = await optimize();
  assert.equal(result.cancelled, true);
  assert.ok(fs.existsSync(file('cancel.avi')));
  assert.equal(fs.existsSync(file('cancel.mp4')), false);
});

test('settings write failure rejects and leaves the queue usable', async t => {
  const { m, file } = setup(t);
  fs.mkdirSync(file('settings.json'));
  await assert.rejects(m.updateSettings({ uiZoom: 1.2 }));
  fs.rmdirSync(file('settings.json'));
  await m.updateSettings({ uiZoom: 1.4 });
  assert.equal(m.storedUiZoom(), 1.4);
});

test('GBZ validation failure prevents original deletion', async t => {
  const { m, dir, file } = setup(t);
  for (const n of ['a.png','b.jpg']) fs.writeFileSync(file(n), n);
  const list = await m.listMediaIn(dir, 170);
  const disk = vm.runInContext('fs', m);
  disk.readFile = (p, ...args) => p.endsWith('.gbz') ? Buffer.from('bad') : fs.promises.readFile(p, ...args);
  await assert.rejects(m.gbzMerge(dir, list, false));
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.gbz')), false);
  for (const n of ['a.png','b.jpg']) assert.equal(fs.readFileSync(file(n),'utf8'), n);
});
