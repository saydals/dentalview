// Run after npm run build with electron tests/viewer-smoke.cjs.
const { app, BrowserWindow, ipcMain, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-render-'));
app.setPath('userData', profile);
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: 'media', privileges: { standard: true, secure: true, corsEnabled: true } }]);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let cancelled = false;
const image = fs.readFileSync(path.join(__dirname, '../electron/icon.png'));
const handlers = {
  'settings:get': () => ({ lastRootPath: 'root' }),
  'settings:set': () => true,
  'ui:getZoom': () => 1,
  'window:getState': () => ({ fullscreen: true }),
  'fs:listRoot': () => ({ rootPath:'root', rootName:'Test', folders:['A','B'].map(id => ({id,name:id,path:id})) }),
  'fs:listMedia': (_, folder) => ['book.gbz','bad.mp4','test.avi','photo.png'].map((name,i) => ({
    path:folder + '/' + name, name, size:10, mod:1, kind:['gbz','video','video','image'][i]
  })),
  'fs:checkThumbs': (_, dir, size, list) => ({ ready:Object.fromEntries(list.map(m => [m.name,'media://file/thumb.png'])) }),
  'gbz:list': () => ['a','b','c'].map(id => ({name:id+'.png',kind:'image'})),
  'gbz:extractEntry': async (_,file,name) => { await wait(name === 'b.png' ? 350 : 10); return name; },
  'fs:ensurePlayable': async () => { await wait(1500); throw new Error('simulated conversion error'); },
  'convert:cancel': () => { cancelled = true; return true; },
};
for (const [channel, fn] of Object.entries(handlers)) ipcMain.handle(channel, fn);

async function exercise() {
  const pause = ms => new Promise(r => setTimeout(r,ms));
  async function until(get, name) {
    for (let i = 0; i < 100; i++) {
      const value = get();
      if (value) return value;
      await pause(30);
    }
    throw Error(name + ' timed out');
  }
  const find = selector => document.querySelector(selector);
  const open = async name => {
    const button = await until(() => find('button[title="' + name + '"]'), name);
    button.dispatchEvent(new MouseEvent('dblclick',{ bubbles:true }));
  };
  const exit = async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}));
    await until(() => !find('canvas'),'exit');
  };
  const hit = element => {
    const r = element.getBoundingClientRect();
    if (!element.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2))) throw Error('button blocked');
    element.click();
  };
  await open('book.gbz');
  const next = await until(() => find('button[title="GBZ 다음"]:not(:disabled)'), 'GBZ');
  next.click();
  await pause(65);
  next.click();
  await pause(480);
  if (!find('img[src$="/c.png"]')) throw Error('out-of-order GBZ image');
  await exit();
  await open('bad.mp4');
  hit(await until(() => find('[role="alert"] button'), 'conversion prompt'));
  const cancel = await until(() => [...document.querySelectorAll('button')].find(b => b.textContent === '취소'), 'cancel');
  hit(cancel);
  await until(() => document.body.innerText.includes('취소했습니다'), 'cancelled');
  await exit();
  find('[data-folder-id="B"]').click();
  await pause(100);
  await open('photo.png');
  await until(() => find('img[src*="B%2Fphoto.png"]')?.naturalWidth, 'B photo');
  await exit();
}

const deadline = setTimeout(() => app.exit(2), 20000);
app.whenReady().then(async () => {
  protocol.handle('media', request => request.url.includes('bad.mp4') ?
    new Response('invalid', {status:404}) : new Response(image, {headers:{'Content-Type':'image/png'}}));
  const win = new BrowserWindow({show:false,width:1400,height:900,webPreferences:{
    preload:path.resolve(__dirname,'../electron/preload.cjs'), backgroundThrottling:false,
  }});
  await win.loadFile(path.resolve(__dirname,'../dist/index.html'));
  await win.webContents.executeJavaScript('(' + exercise.toString() + ')()');
  if (!cancelled) throw Error('cancel IPC missing');
  console.log('PASS: GBZ, playback error, conversion cancellation, folder change');
  clearTimeout(deadline);
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
