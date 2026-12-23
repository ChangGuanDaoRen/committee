// Obsidian CLI 进程执行层（POC-10）。
//
// 安全要求（全部硬编码，不接受调用方放宽）：
// - shell: false，固定可执行文件，argv 数组，绝不拼接 shell 字符串
// - 超时强制终止（先 SIGTERM，再 SIGKILL）
// - stdout / stderr 各自有字节上限，超限立即终止并按错误处理
// - 强制 UTF-8 解码
// - 非零退出码按失败处理，并做保守分类（应用未就绪 / 版本不兼容）
//
// 不做的事：
// - 不自动安装 / 更新 Obsidian
// - 不修改 PATH
// - 不杀用户正在用的 Obsidian 进程
// - 不重试（重试由上层决定，且读命令才允许重试）

import { spawn } from 'node:child_process';
import { cliError, classifyCliFailure, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';

export const DEFAULT_CLI_TIMEOUT_MS = 20 * 1000;
export const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;

/**
 * 创建 CLI Runner。
 *
 * @param {object} [options]
 * @param {string} [options.executable='obsidian'] 固定可执行文件名（不接受调用方传路径）
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxStdoutBytes]
 * @param {number} [options.maxStderrBytes]
 * @param {object} [options.env] 额外环境变量（只增不改）
 * @param {function} [options.spawnImpl] 测试用注入
 */
export function createObsidianCliRunner({
  executable = 'obsidian',
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
  maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
  env = {},
  spawnImpl = spawn,
} = {}) {
  if (typeof executable !== 'string' || executable.trim() === '') {
    throw cliError(OBSIDIAN_CLI_ERROR.CLI_UNAVAILABLE, '可执行文件名不能为空');
  }
  // 拒绝调用方传入路径：只允许裸命令名，避免被诱导执行任意程序
  if (/[\\/]/.test(executable) || /^[A-Za-z]:/.test(executable)) {
    throw cliError(
      OBSIDIAN_CLI_ERROR.CLI_UNAVAILABLE,
      '可执行文件必须是 PATH 中的命令名，不接受路径',
      { executable },
    );
  }

  /**
   * 执行一次 CLI 调用。
   *
   * @param {string[]} argv 已由 Command Policy 校验过的参数数组
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs] 覆盖默认超时（仍受硬上限约束）
   * @returns {Promise<{stdout: string, stderr: string, exitCode: number, durationMs: number}>}
   */
  function run(argv, opts = {}) {
    if (!Array.isArray(argv) || argv.length === 0) {
      return Promise.reject(cliError(OBSIDIAN_CLI_ERROR.COMMAND_REQUIRED, 'argv 不能为空'));
    }
    for (const part of argv) {
      if (typeof part !== 'string') {
        return Promise.reject(cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, 'argv 每项必须是字符串'));
      }
      if (part.includes('\u0000')) {
        return Promise.reject(cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, 'argv 含 NUL 字符'));
      }
    }

    const effectiveTimeout = Math.min(
      Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : timeoutMs,
      timeoutMs,
    );
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(executable, argv, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...env },
        });
      } catch (error) {
        reject(cliError(
          OBSIDIAN_CLI_ERROR.CLI_SPAWN_FAILED,
          `无法启动 Obsidian CLI：${error?.code ?? error?.message}`,
          { code: error?.code ?? null },
        ));
        return;
      }

      let settled = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks = [];
      const stderrChunks = [];
      let killTimer = null;

      const finish = (fn, payload) => {
        if (settled) return;
        settled = true;
        if (killTimer !== null) { clearTimeout(killTimer); killTimer = null; }
        fn(payload);
      };

      const terminate = (reasonCode, message) => {
        // 先温和终止，再兜底强杀
        try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
        }, 2000);
        if (typeof killTimer.unref === 'function') killTimer.unref();
        finish(reject, cliError(reasonCode, message, {
          argvLength: argv.length,
          durationMs: Date.now() - startedAt,
        }));
      };

      const timeoutHandle = setTimeout(() => {
        terminate(
          OBSIDIAN_CLI_ERROR.CLI_TIMEOUT,
          `Obsidian CLI 调用超时（${effectiveTimeout} ms）`,
        );
      }, effectiveTimeout);
      if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();

      child.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxStdoutBytes) {
          clearTimeout(timeoutHandle);
          terminate(
            OBSIDIAN_CLI_ERROR.CLI_OUTPUT_TOO_LARGE,
            `CLI stdout 超过上限 ${maxStdoutBytes} 字节`,
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on('data', (chunk) => {
        stderrBytes += chunk.length;
        if (stderrBytes > maxStderrBytes) {
          clearTimeout(timeoutHandle);
          terminate(
            OBSIDIAN_CLI_ERROR.CLI_OUTPUT_TOO_LARGE,
            `CLI stderr 超过上限 ${maxStderrBytes} 字节`,
          );
          return;
        }
        stderrChunks.push(chunk);
      });

      child.on('error', (error) => {
        clearTimeout(timeoutHandle);
        finish(reject, cliError(
          OBSIDIAN_CLI_ERROR.CLI_SPAWN_FAILED,
          `CLI 进程错误：${error?.code ?? error?.message}`,
          { code: error?.code ?? null },
        ));
      });

      child.on('close', (code, signal) => {
        clearTimeout(timeoutHandle);
        if (settled) return;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        const exitCode = Number.isInteger(code) ? code : null;

        if (signal && exitCode === null) {
          finish(reject, cliError(
            OBSIDIAN_CLI_ERROR.CLI_NONZERO_EXIT,
            `CLI 被信号终止：${signal}`,
            { signal, stderr: tail(stderr) },
          ));
          return;
        }
        if (exitCode !== 0) {
          finish(reject, cliError(
            classifyCliFailure({ exitCode, stderr, stdout }),
            `CLI 退出码 ${exitCode}`,
            { exitCode, stderr: tail(stderr), stdout: tail(stdout) },
          ));
          return;
        }
        finish(resolve, {
          stdout,
          stderr,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  }

  return Object.freeze({
    executable,
    timeoutMs,
    maxStdoutBytes,
    maxStderrBytes,
    run,
  });
}

/** 只保留末尾若干字符用于错误信息，避免把整个输出塞进日志。 */
function tail(text, max = 400) {
  const s = String(text ?? '');
  return s.length <= max ? s : `…${s.slice(-max)}`;
}
