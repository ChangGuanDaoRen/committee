// Loopback OpenAI-compatible model fixture（POC-04）。
//
// 用途：让真实 my-agent RunCoordinator + Agent Loop + Model Client 能跑完整一轮，
// 但不访问任何真实模型服务。
//
// 它同时是「模型可见工具只有 1 个」这条断言的证据来源：
// 把收到的请求体里的 tools 数量与名字记录下来，供测试断言。

import http from 'node:http';

/**
 * 启动 fixture。
 *
 * @param {object} [options]
 * @param {string} [options.finalText='完成'] 最终回答
 * @param {string|null} [options.toolCall] 第一轮要调用的工具名（null 表示不调用）
 * @param {object} [options.toolArgs] 工具参数
 */
export function startModelFixture({
  finalText = '已完成模拟任务。',
  toolCall = null,
  toolArgs = null,
} = {}) {
  /** 每次请求的记录：{ tools, toolNames, messages } */
  const requests = [];
  let turn = 0;

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 容忍 */ }
      const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
      requests.push({
        toolCount: tools.length,
        toolNames: tools.map((t) => t?.function?.name ?? t?.name ?? null),
        toolsRaw: tools,
        messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
      });

      turn += 1;
      // 第一轮：如果要调用工具，返回 tool_call；否则直接给最终文本
      const wantsTool = turn === 1 && toolCall !== null;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const id = `chatcmpl-fixture-${turn}`;
      const created = Math.floor(Date.now() / 1000);

      if (wantsTool) {
        // 分片输出一个 tool_call
        send({
          id, object: 'chat.completion.chunk', created, model: parsed.model ?? 'fixture',
          choices: [{
            index: 0, delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: `call_fixture_${turn}`,
                type: 'function',
                function: { name: toolCall, arguments: JSON.stringify(toolArgs ?? {}) },
              }],
            }, finish_reason: null,
          }],
        });
        send({
          id, object: 'chat.completion.chunk', created, model: parsed.model ?? 'fixture',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        });
      } else {
        send({
          id, object: 'chat.completion.chunk', created, model: parsed.model ?? 'fixture',
          choices: [{ index: 0, delta: { role: 'assistant', content: finalText }, finish_reason: null }],
        });
        send({
          id, object: 'chat.completion.chunk', created, model: parsed.model ?? 'fixture',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
