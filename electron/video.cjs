const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

// 목록 검사, 썸네일, 변환이 하나의 실행 한도를 공유한다.
const waiting = [];
let running = 0;
function schedule(fn, signal) {
  return new Promise((resolve, reject) => {
    function cancelWaiting() {
      const index = waiting.indexOf(start);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    }
    function start() {
      signal?.removeEventListener('abort', cancelWaiting);
      if (signal?.aborted) {
        reject(signal.reason);
        return false;
      }
      running++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        running--;
        while (waiting.length && !waiting.shift()()) { /* 취소된 요청 건너뛰기 */ }
      });
      return true;
    }
    if (running < 3 || signal?.aborted) start();
    else {
      waiting.push(start);
      signal?.addEventListener('abort', cancelWaiting, { once: true });
    }
  });
}

function seconds(value) {
  const parts = value?.match(/(\d+):(\d+):([\d.]+)/);
  if (!parts) return undefined;
  return +parts[1] * 3600 + +parts[2] * 60 + +parts[3];
}

function createVideoTools(binary) {
  /** @param {string[]} args
   * @param {{signal?: AbortSignal, probe?: boolean, timeout?: number, progress?: (pct:number)=>void, duration?:number}} [options]
   */
  function run(args, { signal, probe = false, timeout = 120000, progress, duration } = {}) {
    return schedule(() => new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn(binary(), ['-nostdin', '-hide_banner', ...args], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let log = '', failure, last = -1;
      function stop(reason) {
        failure = reason;
        child.kill('SIGKILL');
      }
      const abort = () => stop(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => stop(new Error('FFmpeg 시간 초과')), timeout);
      child.stderr.on('data', chunk => {
        log = (log + chunk).slice(-131072);
        if (progress && duration) {
          const current = seconds(/time=\s*([\d:.]+)/.exec(String(chunk))?.[1]);
          if (current == null) return;
          const pct = Math.min(99, Math.round(100 * current / duration));
          if (pct > last) { last = pct; progress(pct); }
        }
      });
      child.once('error', error => { failure = error; });
      child.once('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (failure) reject(failure);
        else if (code === 0 || probe) resolve(log);
        else reject(new Error('FFmpeg 실패 ' + log.slice(-500)));
      });
    }), signal);
  }

  async function inspect(file, signal) {
    // 출력 파일 없는 -i 검사는 정상 입력에서도 종료 코드가 1이다.
    const log = await run(['-i', file], { probe: true, timeout: 10000, signal });
    const tracks = [...log.matchAll(/^\s*Stream #\d+:\d+[^:\r\n]*:\s*(\w+):\s*([\w-]+)/gm)];
    const codecs = type => tracks.filter(m => m[1] === type).map(m => m[2]);
    const videos = codecs('Video'), audios = codecs('Audio');
    return {
      duration: seconds(/Duration:\s*([\d:.]+)/.exec(log)?.[1]),
      videos, audios, extra: tracks.length - videos.length - audios.length,
      compatible: videos[0] === 'h264' && (!audios.length || audios[0] === 'aac'),
    };
  }

  async function transcode(file, temp, info, signal, progress, replace) {
    if (!info.videos.length || !(info.duration > 0) || info.duration > 300)
      throw new Error('영상 또는 재생 시간을 확인할 수 없습니다.');
    if (replace && (info.videos.length !== 1 || info.audios.length > 1 || info.extra))
      throw new Error('여러 트랙이 있어 원본을 보존했습니다.');
    const codec = info.compatible && replace ? ['-c', 'copy'] :
      ['-c:v', 'libx264', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k'];
    await run(['-n', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0?', ...codec,
      '-movflags', '+faststart', temp], { signal, timeout: 900000, progress, duration: info.duration });
    const output = await inspect(temp, signal);
    if (!output.compatible || output.videos.length !== 1 || output.audios.length !== Math.min(1, info.audios.length)
      || !(output.duration > 0) || Math.abs(output.duration - info.duration) > 0.25)
      throw new Error('변환된 영상의 길이 또는 트랙이 일치하지 않습니다.');
    if (replace) {
      await run(['-v', 'error', '-xerror', '-i', temp, '-map', '0', '-f', 'null', '-'],
        { signal, timeout: 900000 });
    }
    signal.throwIfAborted();
  }

  return { run, inspect, transcode };
}

// 원본 교체용 임시 파일은 대상과 같은 드라이브의 전용 폴더에만 만든다.
async function publishVideo(file, info, tools, signal, progress, commit) {
  const dir = path.dirname(file);
  const work = await fs.mkdtemp(path.join(dir, '.dv-convert-'));
  const temp = path.join(work, 'out.mp4');
  try {
    const before = await fs.stat(file);
    await tools.transcode(file, temp, info, signal, progress, true);
    const stem = path.parse(file).name;
    for (let n = 0; ; n++) {
      signal.throwIfAborted();
      const target = path.join(dir, stem + (n ? ' (' + n + ')' : '') + '.mp4');
      try {
        await fs.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
      } catch (e) {
        if (e.code === 'EEXIST') continue;
        throw e;
      }
      try {
        const after = await fs.stat(file);
        if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
          throw new Error('변환 중 원본이 변경됐습니다.');
        signal.throwIfAborted();
        commit(true);
        await fs.unlink(file);
      } catch (e) {
        await fs.unlink(target).catch(console.error);
        throw e;
      } finally { commit(false); }
      return target;
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(console.error);
  }
}

module.exports = { createVideoTools, publishVideo };
