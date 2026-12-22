/**
 * G.722 编解码适配：项目内没有纯 JavaScript 实现，因此委托给系统 ffmpeg。
 *
 * 数据与格式：PCM 一律是 16 kHz 单声道 s16le（每样本 2 字节）；20 ms 对应 320 个
 * PCM 样本（640 字节），经 `g722` 编码器输出 160 字节原始 G.722 负载。解码方向
 * 接受无容器头的原始 G.722 字节流，强制输出 16 kHz 单声道 s16le PCM。
 *
 * 传输与进程：通过 stdin/stdout 管道传递二进制数据，不落临时文件；stderr 只用于
 * 失败时提取末尾诊断信息。二进制路径由 DSH_SIP_NOTIFY_FFMPEG 覆盖，默认 `ffmpeg`。
 * runProcess 默认 20 秒超时，探测 `-encoders` 为 5 秒；超时会尽力 kill 子进程并
 * 立即结算 Promise，不等待可能挂起的 close 事件。stdin 写入错误被吞掉，因为 ffmpeg
 * 失败退出时关闭管道产生的 EPIPE 不应变成未处理的 error 事件，真正的原因由退出码/
 * stderr 报告。探测结果在进程内缓存一次（包括不可用）。
 *
 * 边界：本文件只负责子进程编解码与能力探测，不接触 DSH 服务、SIP 会话或配置对象，
 * 也不做重采样或响度处理；调用方负责传入目标采样率/声道正确的 PCM，并检查输出非空。
 */

import { spawn } from 'node:child_process';

// 缓存的是探测 Promise 而不是布尔值，让并发的首次报价共用同一个 ffmpeg 子进程。
let g722Probe = null;

/**
 * 返回当前使用的 ffmpeg 可执行文件名或路径。
 * 每次调用重新读取环境变量，便于调用方/测试在进程内设置 DSH_SIP_NOTIFY_FFMPEG；
 * 未设置时回退到 PATH 中的 `ffmpeg`。
 *
 * @returns {string} ffmpeg 命令名或绝对路径。
 */
function ffmpegCommand() {
  return process.env.DSH_SIP_NOTIFY_FFMPEG || 'ffmpeg';
}

/**
 * 启动 ffmpeg 子进程，把 input 写入 stdin，收集 stdout 为 Buffer。
 * 仅当进程以退出码 0 正常结束时 resolve；启动失败、超时、非零退出码或其他错误
 * 都会 reject 带命令/退出码/末尾 stderr 的错误。stderr 只保留尾部，避免日志无限
 * 占内存。超时会尽力 kill 子进程并立刻 reject，即使 kill 失败也不再等待。
 *
 * @param {string} command ffmpeg 命令名或路径。
 * @param {string[]} args ffmpeg 参数。
 * @param {Uint8Array|Buffer} input 写入 stdin 的二进制输入。
 * @param {number} [timeoutMs=20000] 子进程整次运行的超时（毫秒）。
 * @returns {Promise<Buffer>} 子进程 stdout 的全部字节。
 * @throws {Error} 无法启动、超时或退出码非 0 时 reject。
 */
function runProcess(command, args, input, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const stdout = [];
    const stderr = [];
    /**
     * Promise 的单次结算入口：清除超时定时器，忽略后续迟到的 close/error 回调，
     * 保证 resolve/reject 最多调用一次。
     *
     * @param {Error|null} error 非空时 reject，否则 resolve。
     * @param {Buffer} [value] 成功时的 stdout 内容。
     * @returns {void}
     */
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
      // spawn 参数非法等同步失败会直接抛错；ENOENT 等异步启动失败走 error 事件。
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
        // 尽力清理；即使 kill 失败也不再等待子进程，避免 Promise 永远挂起。
      }
      finish(new Error(`${command} 音频编解码超时。`));
    }, timeoutMs);
    // ffmpeg 提前失败并关闭 stdin 时写入端会产生 EPIPE；这里吞掉该事件，最终由
    // close 的退出码或 error 事件决定 Promise 结果，避免未处理的流错误。
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => {
      stderr.push(chunk);
      // 只保留最后一块，足够拼出末尾错误行，又避免异常 ffmpeg 持续刷日志耗尽内存。
      if (stderr.reduce((sum, item) => sum + item.length, 0) > 8192) {
        stderr.splice(0, stderr.length - 1);
      }
    });
    // 子进程无法启动时触发 error，由 finish 统一 reject 并清定时器；
    // 之后即使还有迟到的回调，也会被 settled 标志忽略。
    child.once('error', (error) => {
      finish(new Error(`无法启动 ${command}：${error.message || error}`));
    });
    child.once('close', (code) => {
      if (code === 0) {
        // close 在 stdout/stderr 都关闭后才触发，此处 Buffer.concat 已拿到全部输出。
        finish(null, Buffer.concat(stdout));
        return;
      }
      // 失败时只取最后 3 行 stderr，避免把冗长的 ffmpeg 日志塞进上层错误信息。
      const detail = Buffer.concat(stderr).toString('utf8').trim().split(/\r?\n/).slice(-3).join(' ');
      finish(new Error(`${command} 处理音频失败（退出码 ${code}）${detail ? `：${detail}` : ''}`));
    });
    // 写入完整输入并关闭 stdin，让 ffmpeg 把管道 EOF 当作原始字节流的结束。
    child.stdin.end(input);
  });
}

/**
 * 启动一次 `ffmpeg -encoders` 探测是否存在 g722 编码器。
 * 只读取 stdout；任何失败（同步抛错、error 事件、5 秒超时、非零退出或未匹配）都
 * resolve false 而非 reject，保证能力探测不会阻断 PCMU/Opus 报价。超时会 kill 进程。
 *
 * @returns {Promise<boolean>} ffmpeg 可用且列出 g722 编码器时为 true。
 */
function probeG722WithFfmpeg() {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const stdout = [];
    /**
     * 单次 resolve 布尔结果的守卫；忽略超时之后才到达的 close/error。
     *
     * @param {boolean} available 探测结果。
     * @returns {void}
     */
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
    // 异步启动失败（如命令不存在）时无需再等 close；清理计时器并视为不可用。
    child.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(stdout).toString('utf8');
      // 按独立单词匹配 g722，避免 `libg722...` 之类的名称造成误报；非零退出同样不可用。
      finish(code === 0 && /(^|\s)g722(\s|$)/m.test(text));
    });
  });
}

// ── 对外能力 ────────────────────────────────────────────────────
/**
 * 探测系统 ffmpeg 是否提供 g722 编码器，并在进程内缓存这次探测。
 * 首次调用创建探测 Promise；后续调用（包括失败/不可用结果）复用同一个 Promise，
 * 避免每次报价都重启 ffmpeg。探测内部把异常归一为 false，因此此处正常只 resolve。
 *
 * @returns {Promise<boolean>} g722 编码器可用时为 true；否则为 false。
 */
export async function isG722Available() {
  if (!g722Probe) {
    g722Probe = probeG722WithFfmpeg();
  }
  return g722Probe;
}

/**
 * 用 ffmpeg 把 16 kHz 单声道 PCM16LE 编码为原始 G.722 字节流。
 * 输入/输出均走管道，不产生临时文件；传入的 PCM 需已按整帧补齐，调用方会再检查
 * 输出长度。默认 20 秒超时，失败或超时会 reject。
 *
 * @param {Uint8Array|Buffer} pcm16k 16 kHz 单声道 s16le PCM。
 * @returns {Promise<Buffer>} 原始 G.722 负载，每 20 ms 帧 160 字节。
 * @throws {Error} ffmpeg 不可用、超时、退出码非 0 或没有任何输出时抛出。
 */
export async function encodeG722(pcm16k) {
  const encoded = await runProcess(ffmpegCommand(), [
    '-hide_banner',
    '-loglevel', 'error',
    // 显式声明输入为无容器的 s16le/16 kHz/单声道，避免 ffmpeg 靠探测猜测格式。
    '-f', 's16le',
    '-ar', '16000',
    '-ac', '1',
    '-i', 'pipe:0',
    '-c:a', 'g722',
    // G.722 没有容器封装，直接输出原始负载并通过 stdout 取回。
    '-f', 'g722',
    'pipe:1',
  ], pcm16k);
  if (!encoded.length) {
    throw new Error('G.722 编码没有返回音频。');
  }
  return encoded;
}

/**
 * 用 ffmpeg 把原始 G.722 字节流解码为 16 kHz 单声道 PCM16LE。
 * 输入/输出均走管道；G.722 的 RTP 负载没有容器头，必须显式指定 `-f g722` 与
 * 输出 s16le/16 kHz/单声道。默认 20 秒超时，失败、超时或输出为空会 reject。
 *
 * @param {Uint8Array|Buffer} g722 原始 G.722 字节流（通常来自累积的 RTP 负载）。
 * @returns {Promise<Buffer>} 16 kHz 单声道 s16le PCM。
 * @throws {Error} ffmpeg 不可用、超时、退出码非 0 或没有任何输出时抛出。
 */
export async function decodeG722(g722) {
  const pcm = await runProcess(ffmpegCommand(), [
    '-hide_banner',
    '-loglevel', 'error',
    // 原始 G.722 负载不带容器头，显式 demuxer 才能按帧解码；输出固定 16 kHz。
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
