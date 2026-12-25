    // 全局来电响铃：用 Web Audio 合成双音（440+480 Hz）循环，避免依赖外部音频文件。
    // 浏览器若因自动播放策略挂起 AudioContext，则在用户首次点击/按键时解锁。
    function createRingtone() {
      if (typeof window === 'undefined') {
        return { start() {}, stop() {} };
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return { start() {}, stop() {} };
      }
      let context = null;
      let timer = null;
      let started = false;
      let stopped = false;
      let unlock = null;
      const nodes = new Set();

      const unlockContext = () => {
        if (!context || context.state !== 'suspended') {
          return;
        }
        try {
          const resumed = context.resume?.();
          if (resumed && typeof resumed.catch === 'function') {
            resumed.catch(() => {});
          }
        } catch {
          // 无法解锁时保留视觉来电界面，等待下一次用户手势。
        }
      };

      const burst = () => {
        if (stopped || !context || context.state === 'closed') {
          return;
        }
        unlockContext();
        try {
          const now = context.currentTime;
          const gain = context.createGain();
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(0.05, now + 0.015);
          gain.gain.setValueAtTime(0.05, now + 0.32);
          gain.gain.linearRampToValueAtTime(0.0001, now + 0.36);
          gain.connect(context.destination);
          let ended = 0;
          for (const frequency of [440, 480]) {
            const oscillator = context.createOscillator();
            oscillator.type = 'sine';
            oscillator.frequency.setValueAtTime(frequency, now);
            oscillator.connect(gain);
            oscillator.start(now);
            oscillator.stop(now + 0.38);
            nodes.add(oscillator);
            oscillator.onended = () => {
              nodes.delete(oscillator);
              ended += 1;
              if (ended === 2) {
                try {
                  gain.disconnect();
                } catch {
                  // 音频上下文可能已关闭。
                }
              }
            };
          }
        } catch {
          // 响铃失败不影响来电弹窗。
        }
      };

      const cycle = () => {
        if (stopped) {
          return;
        }
        burst();
        timer = setTimeout(() => {
          if (stopped) {
            return;
          }
          burst();
          timer = setTimeout(() => {
            if (stopped) {
              return;
            }
            timer = setTimeout(cycle, 1200);
          }, 700);
        }, 250);
      };

      return {
        start() {
          if (started || stopped) {
            return;
          }
          started = true;
          try {
            context = new AudioCtx();
            if (context.state === 'suspended') {
              unlock = () => unlockContext();
              window.addEventListener('pointerdown', unlock, true);
              window.addEventListener('keydown', unlock, true);
              unlockContext();
            }
            cycle();
          } catch {
            stopped = true;
          }
        },
        stop() {
          stopped = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (unlock) {
            window.removeEventListener('pointerdown', unlock, true);
            window.removeEventListener('keydown', unlock, true);
            unlock = null;
          }
          for (const node of nodes) {
            try {
              node.stop();
            } catch {
              // 振荡器可能已自然结束。
            }
          }
          nodes.clear();
          if (context) {
            try {
              const closed = context.close();
              if (closed && typeof closed.catch === 'function') {
                closed.catch(() => {});
              }
            } catch {
              // 音频上下文可能已关闭。
            }
            context = null;
          }
        },
      };
    }

    // ── 浏览器实时音频桥 ─────────────────────────────────────────
    // 浏览器采集麦克风 → 降采样为 8 kHz s16le PCM → HTTP POST → Host 编码 PCMU
    // 发到 RTP；Host 解码的 RTP PCM 经 HTTP 长轮询返回，浏览器用 Web Audio 播放。
    // 只在用户点击“拨打/接听”后创建，通话结束或组件卸载时 stop() 释放麦克风。
    function bytesToBase64(bytes) {
      let binary = '';
      const chunk = 0x8000;
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
      }
      return btoa(binary);
    }

    function base64ToInt16(base64) {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    }

    async function createSoftphoneAudio(callId, handlers = {}) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('浏览器不支持麦克风采集。');
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('浏览器不支持 Web Audio。');
      }
      const audioContext = new AudioCtx();
      let stream = null;
      let source = null;
      let processor = null;
      let sink = null;
      let stopped = false;
      // 接管流程先创建音频通道但不送出麦克风，等 Host 播完接管提示再取消静音。
      let muted = handlers.startMuted === true;
      let failed = false;
      let sending = false;
      let receiveController = null;
      const pendingSamples = [];
      const sendQueue = [];
      const playbackQueue = [];
      const ratio = audioContext.sampleRate / 8000;
      let scheduledUntil = 0;
      let playbackStarted = false;
      let prebufferTimer = null;
      const sendUrl = new URL('api/sip-notify/audio/send', document.baseURI).href;
      const receiveUrl = new URL(
        `api/sip-notify/audio/recv?callId=${encodeURIComponent(callId)}`,
        document.baseURI,
      ).href;

      const cleanup = () => {
        if (stopped) {
          return;
        }
        stopped = true;
        if (prebufferTimer) {
          clearTimeout(prebufferTimer);
          prebufferTimer = null;
        }
        try {
          receiveController?.abort();
        } catch {
          // 取流请求可能已经结束。
        }
        try {
          if (processor) {
            processor.onaudioprocess = null;
          }
          source?.disconnect();
          processor?.disconnect();
          sink?.disconnect();
        } catch {
          // 节点可能已随音频上下文关闭。
        }
        try {
          stream?.getTracks().forEach((track) => track.stop());
        } catch {
          // 忽略释放麦克风时的异常。
        }
        // 断开通话后队列里可能还压着数百帧 PCM；不置空会让整个 Float32Array/Base64
        // 队列跟着闭包与定时器常驻，长时间多通电话后形成持续增长的内存占用。
        stream = null;
        source = null;
        processor = null;
        sink = null;
        pendingSamples.length = 0;
        sendQueue.length = 0;
        playbackQueue.length = 0;
        try {
          const closed = audioContext.close();
          if (closed && typeof closed.catch === 'function') {
            closed.catch(() => {});
          }
        } catch {
          // 忽略关闭音频上下文时的异常。
        }
      };

      const schedulePlayback = () => {
        if (stopped || playbackQueue.length === 0) {
          return;
        }
        const now = audioContext.currentTime;
        if (scheduledUntil < now) {
          // 欠载后先留 40 ms 重新建立缓冲，避免紧贴当前时间播放造成爆音/毛刺。
          scheduledUntil = now + 0.04;
        }
        while (playbackQueue.length > 0) {
          const float = playbackQueue.shift();
          const buffer = audioContext.createBuffer(1, float.length, 8000);
          buffer.copyToChannel(float, 0);
          const player = audioContext.createBufferSource();
          player.buffer = buffer;
          player.connect(audioContext.destination);
          player.start(scheduledUntil);
          scheduledUntil += buffer.duration;
        }
      };

      const enqueuePlayback = (base64) => {
        const samples = base64ToInt16(base64);
        if (samples.length === 0) {
          return;
        }
        const float = new Float32Array(samples.length);
        for (let index = 0; index < samples.length; index += 1) {
          float[index] = samples[index] / 32768;
        }
        playbackQueue.push(float);
        if (playbackStarted) {
          schedulePlayback();
          return;
        }
        // 先攒约 80 ms 再开播，吸收 HTTP 长轮询与主线程调度的抖动。
        if (playbackQueue.length >= 4) {
          playbackStarted = true;
          schedulePlayback();
        } else if (!prebufferTimer) {
          prebufferTimer = setTimeout(() => {
            prebufferTimer = null;
            if (!stopped && !playbackStarted && playbackQueue.length > 0) {
              playbackStarted = true;
              schedulePlayback();
            }
          }, 80);
        }
      };

      const flushSend = async () => {
        if (sending || stopped || failed) {
          return;
        }
        sending = true;
        try {
          while (!stopped && !failed && sendQueue.length > 0) {
            const pcm = sendQueue.shift();
            let response;
            try {
              response = await fetch(sendUrl, {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ callId, pcm }),
              });
            } catch (error) {
              throw new Error(`音频上传失败：${String(error?.message || error)}`);
            }
            if (!response.ok) {
              let message = `HTTP ${response.status}`;
              try {
                const body = await response.json();
                if (body?.error) {
                  message = String(body.error);
                }
              } catch {
                // 非 JSON 错误响应保留 HTTP 状态码。
              }
              throw new Error(message);
            }
          }
        } catch (error) {
          failed = true;
          const message = String(error?.message || error);
          // 对方强制挂断后浏览器可能还会发出最后一帧，按正常结束处理，不弹错误。
          if (!/通话不存在或已结束/.test(message)) {
            handlers.onError?.(error);
          }
        } finally {
          sending = false;
          if (!stopped && !failed && sendQueue.length > 0) {
            void flushSend();
          }
        }
      };

      const receiveLoop = async () => {
        while (!stopped) {
          const controller = new AbortController();
          receiveController = controller;
          try {
            const response = await fetch(receiveUrl, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              signal: controller.signal,
            });
            if (!response.ok) {
              let message = `HTTP ${response.status}`;
              try {
                const body = await response.json();
                if (body?.error) {
                  message = String(body.error);
                }
              } catch {
                // 非 JSON 错误响应保留 HTTP 状态码。
              }
              throw new Error(message);
            }
            const message = await response.json();
            if (stopped) {
              return;
            }
            if (message?.ended) {
              // 对端已挂断：立即释放麦克风和播放资源，等待状态轮询清理通话条。
              cleanup();
              return;
            }
            const chunks = Array.isArray(message?.chunks)
              ? message.chunks
              : (typeof message?.pcm === 'string' && message.pcm ? [message.pcm] : []);
            for (const chunk of chunks) {
              if (typeof chunk === 'string' && chunk) {
                enqueuePlayback(chunk);
              }
            }
          } catch (error) {
            if (stopped || error?.name === 'AbortError') {
              return;
            }
            if (/通话不存在或已结束/.test(String(error?.message || error))) {
              cleanup();
              return;
            }
            handlers.onError?.(error);
            return;
          }
        }
      };

      try {
        await audioContext.resume?.();
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        source = audioContext.createMediaStreamSource(stream);
        processor = audioContext.createScriptProcessor(1024, 1, 1);
        sink = audioContext.createGain();
        sink.gain.value = 0;
        source.connect(processor);
        processor.connect(sink);
        sink.connect(audioContext.destination);
        let accumulator = 0;
        let count = 0;
        processor.onaudioprocess = (event) => {
          if (stopped || muted) {
            return;
          }
          const input = event.inputBuffer.getChannelData(0);
          for (let index = 0; index < input.length; index += 1) {
            accumulator += input[index];
            count += 1;
            if (count >= ratio) {
              const sample = accumulator / count;
              accumulator = 0;
              count = 0;
              const clamped = Math.max(-1, Math.min(1, sample));
              pendingSamples.push(clamped < 0 ? clamped * 32768 : clamped * 32767);
            }
          }
          // 每 160 样本（20 ms）发送一帧，保持与 RTP 20 ms 节拍一致，避免成对突发帧。
          while (pendingSamples.length >= 160) {
            const chunk = pendingSamples.splice(0, 160);
            const pcm = new Int16Array(chunk);
            sendQueue.push(bytesToBase64(new Uint8Array(pcm.buffer)));
            if (sendQueue.length > 150) {
              sendQueue.shift();
            }
          }
          if (sendQueue.length > 0) {
            void flushSend();
          }
        };
        void receiveLoop();
        return {
          callId,
          stop: cleanup,
          setMuted: (value) => {
            muted = value === true;
          },
        };
      } catch (error) {
        cleanup();
        throw error;
      }
    }

    const PHONE_KEYS = [
      ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
      ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
      ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
      ['*', ''], ['0', '+'], ['#', ''],
    ];

    // 标准 DTMF 双音频率（低音组 + 高音组）。点击拨号键时用 Web Audio
    // 直接合成约 160 ms 的短音，作为本机按键反馈；不依赖麦克风权限，也不写入日志。
    const DIAL_TONE_FREQUENCIES = {
      '1': [697, 1209],
      '2': [697, 1336],
      '3': [697, 1477],
      '4': [770, 1209],
      '5': [770, 1336],
      '6': [770, 1477],
      '7': [852, 1209],
      '8': [852, 1336],
      '9': [852, 1477],
      '*': [941, 1209],
      '0': [941, 1336],
      '#': [941, 1477],
    };
    let dialToneContext = null;
    let dialToneCloseTimer = null;

    function releaseDialToneContext() {
      const context = dialToneContext;
      dialToneContext = null;
      if (!context) {
        return;
      }
      try {
        const closed = context.close();
        if (closed && typeof closed.catch === 'function') {
          closed.catch(() => {});
        }
      } catch {
        // 上下文可能已被浏览器关闭。
      }
    }

    function scheduleDialToneClose() {
      if (dialToneCloseTimer) {
        clearTimeout(dialToneCloseTimer);
      }
      // 按键音本身只有约 170 ms；连击结束后再留一点余量就主动关闭 AudioContext，
      // 避免一个从不释放的全局 AudioContext 长期占用音频输出设备。
      dialToneCloseTimer = setTimeout(() => {
        dialToneCloseTimer = null;
        releaseDialToneContext();
      }, 400);
      if (dialToneCloseTimer && typeof dialToneCloseTimer.unref === 'function') {
        dialToneCloseTimer.unref();
      }
    }

    function playDialTone(key) {
      const frequencies = DIAL_TONE_FREQUENCIES[key];
      if (!frequencies || typeof window === 'undefined') {
        return;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return;
      }
      if (dialToneCloseTimer) {
        clearTimeout(dialToneCloseTimer);
        dialToneCloseTimer = null;
      }
      try {
        if (!dialToneContext || dialToneContext.state === 'closed') {
          dialToneContext = new AudioCtx();
        }
        const context = dialToneContext;
        if (context.state === 'suspended') {
          const resumed = context.resume?.();
          if (resumed && typeof resumed.catch === 'function') {
            resumed.catch(() => {});
          }
        }
        const now = context.currentTime;
        const gain = context.createGain();
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.08, now + 0.008);
        gain.gain.setValueAtTime(0.08, now + 0.11);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.16);
        gain.connect(context.destination);
        let ended = 0;
        for (const frequency of frequencies) {
          const oscillator = context.createOscillator();
          oscillator.type = 'sine';
          oscillator.frequency.setValueAtTime(frequency, now);
          oscillator.connect(gain);
          oscillator.start(now);
          oscillator.stop(now + 0.17);
          oscillator.onended = () => {
            ended += 1;
            if (ended === frequencies.length) {
              try {
                gain.disconnect();
              } catch {
                // 音频上下文可能已关闭。
              }
            }
          };
        }
      } catch {
        // 浏览器不支持或拒绝创建 AudioContext 时静默跳过，不影响拨号。
      } finally {
        scheduleDialToneClose();
      }
    }
