import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPrivateOrReservedAddress, validateEndpoint, resolveAndValidateEndpoint, createOpenAiCompatibleProvider } from '../../src/runtime/model/openai-compatible-provider.mjs';

test('PS1：私有/保留地址识别（IPv4/IPv6/mapped）', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', 'ff02::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateOrReservedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888']) {
    assert.equal(isPrivateOrReservedAddress(ip), false, ip);
  }
});

test('PS2：生产 Provider 必须显式 allowedHosts；HTTPS 且无 UserInfo/Fragment', () => {
  assert.throws(() => validateEndpoint('https://api.example.com/', { testOnly: false }), /allowedHosts/);
  assert.throws(() => validateEndpoint('https://user:pass@api.example.com/', { testOnly: false, allowedHosts: ['api.example.com'] }), /凭据/);
  assert.throws(() => validateEndpoint('https://api.example.com/#x', { testOnly: false, allowedHosts: ['api.example.com'] }), /Fragment/);
  assert.ok(validateEndpoint('https://api.example.com/', { testOnly: false, allowedHosts: ['api.example.com'] }));
});

test('PS3：DNS 混合公有/私有地址拒绝', async () => {
  const url = new URL('https://api.example.com/');
  await assert.rejects(() => resolveAndValidateEndpoint(url, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }],
  }), /私有/);
});

test('PS4：DNS 结果固定为公网 IP', async () => {
  const url = new URL('https://api.example.com/');
  const out = await resolveAndValidateEndpoint(url, { lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
  assert.equal(out[0].address, '8.8.8.8');
});

test('PS5：test_only 回环允许；requestOverride 生产模式拒绝', () => {
  assert.ok(validateEndpoint('http://127.0.0.1:1234/', { testOnly: true }));
  assert.throws(() => createOpenAiCompatibleProvider({
    baseUrl: 'https://api.example.com/', allowedHosts: ['api.example.com'], apiKey: 'x',
    requestOverride: async () => ({ choices: [{ message: { content: 'x' } }] }),
  }), /requestOverride/);
});

test('PS6：AbortSignal 真正终止本地 HTTP 请求', async (t) => {
  const server = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200); res.end('{}'); }, 5000); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  const provider = createOpenAiCompatibleProvider({
    baseUrl: `http://127.0.0.1:${port}/`, testOnly: true, apiKey: 'x', timeoutMs: 10000,
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(() => provider.generate({ messages: [{ role: 'user', content: 'x' }], signal: controller.signal }), /取消|aborted/i);
});

test('PS7：文档/TEST-NET/共享/保留地址与 IPv6 文档/转换地址拒绝', () => {
  for (const ip of ['192.0.0.1', '192.88.99.1', '198.51.100.1', '203.0.113.1', '240.0.0.1', '2001:db8::1', '2002::1', '64:ff9b::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateOrReservedAddress(ip), true, ip);
  }
});

test('PS8：生产端口限制只允许 443（除非 allowlist 显式配置）', () => {
  assert.throws(() => validateEndpoint('https://api.example.com:8443/', { allowedHosts: ['api.example.com'] }), /端口/);
  assert.ok(validateEndpoint('https://api.example.com:8443/', { allowedHosts: ['api.example.com'], allowedPorts: [8443] }));
});
