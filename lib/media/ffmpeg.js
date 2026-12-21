// G.722 编解码适配：项目内没有纯 JavaScript 实现，因此委托给系统 ffmpeg。
//
// 这些辅助函数通过 stdin/stdout 流式传输原始 PCM / G.722 数据，不落临时
// 文件；本插件也不分发 ffmpeg，二进制路径可用 DSH_SIP_NOTIFY_FFMPEG 覆盖。

import { spawn } from 'node:child_process';

let g722Probe = null;

function ffmpegCommand() {
  return process.env.DSH_SIP_NOTIFY_FFMPEG || 'ffmpeg';
}

// 启动子进程并把 input 写入 stdin，收集 stdout；超时或非零退出码都会转为错误。
// stderr 只保留最后若干行用于报错，避免 ffmpeg 日志无限占内存。
function runProcess(command, args, input, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const stdout = [];
    const stderr = [];
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(new Error(`无法启动 ${command}：${error.message || error}`));
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 尽力清理；即使 kill 失败也不再等待子进程。
      }
      finish(new Error(`${command} 音频编解码超时。`));
    }, timeoutMs);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => {
      stderr.push(chunk);
      if (stderr.reduce((sum, item) => sum + item.length, 0) > 8192) {
        stderr.splice(0, stderr.length - 1);
      }
    });
    child.once('error', (error) => {
      finish(new Error(`无法启动 ${command}：${error.message || error}`));
    });
    child.once('close', (code) => {
      if (code === 0) {
        finish(null, Buffer.concat(stdout));
        return;
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim().split(/\r?\n/).slice(-3).join(' ');
      finish(new Error(`${command} 处理音频失败（退出码 ${code}）${detail ? `：${detail}` : ''}`));
    });
    child.stdin.end(input);
  });
}

function probeG722WithFfmpeg() {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const stdout = [];
    const finish = (available) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(available);
    };
    let child;
    try {
      child = spawn(ffmpegCommand(), ['-hide_banner', '-encoders'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 尽力清理；探测超时视为不可用。
      }
      finish(false);
    }, 5000);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(stdout).toString('utf8');
      finish(code === 0 && /(^|\s)g722(\s|$)/m.test(text));
    });
  });
}

// ── 对外能力 ────────────────────────────────────────────────────
// 探测结果只缓存一次（包括「不可用」），避免每次报价都重启 ffmpeg。
export async function isG722Available() {
  if (!g722Probe) {
    g722Probe = probeG722WithFfmpeg();
  }
  return g722Probe;
}

// 16 kHz 单声道 PCM16 → 原始 G.722 字节流。
export async function encodeG722(pcm16k) {
  const encoded = await runProcess(ffmpegCommand(), [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 's16le',
    '-ar', '16000',
    '-ac', '1',
    '-i', 'pipe:0',
    '-c:a', 'g722',
    '-f', 'g722',
    'pipe:1',
  ], pcm16k);
  if (!encoded.length) {
    throw new Error('G.722 编码没有返回音频。');
  }
  return encoded;
}

// 原始 G.722 字节流 → 16 kHz 单声道 PCM16。
export async function decodeG722(g722) {
  const pcm = await runProcess(ffmpegCommand(), [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'g722',
    '-i', 'pipe:0',
    '-f', 's16le',
    '-ar', '16000',
    '-ac', '1',
    'pipe:1',
  ], g722);
  if (!pcm.length) {
    throw new Error('G.722 解码没有返回音频。');
  }
  return pcm;
}
