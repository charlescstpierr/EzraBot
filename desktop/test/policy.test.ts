import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frameNavigationVerdict, isAppUrl, navigationVerdict, pageAction, subFrameNavigationVerdict, windowOpenVerdict } from '../src/policy';

const origin = 'http://127.0.0.1:4318';

test('only the exact server origin is the application', () => {
  assert.equal(isAppUrl('http://127.0.0.1:4318/', origin), true);
  assert.equal(isAppUrl('http://127.0.0.1:4318/api/view?after=2', origin), true);
  for (const url of ['http://127.0.0.1:4317/', 'http://localhost:4318/', 'https://127.0.0.1:4318/', 'http://127.0.0.1:4318.evil.example/',
    'file:///etc/passwd', 'not a url']) {
    assert.equal(isAppUrl(url, origin), false, url);
  }
  assert.equal(isAppUrl('http://127.0.0.1:4318/', null), false, 'nothing is allowed while no server runs');
});

test('will-navigate never leaves the server origin', () => {
  assert.deepEqual(navigationVerdict('http://127.0.0.1:4318/advanced', origin), { kind: 'allow' });
  for (const url of ['https://example.com/', 'http://localhost:4318/', 'file:///etc/passwd', 'javascript:alert(1)',
    'data:text/html,<script>1</script>', 'chrome://settings', 'devtools://devtools', 'about:blank', 'ftp://example.com/']) {
    assert.deepEqual(navigationVerdict(url, origin), { kind: 'deny' }, url);
  }
});

test('the error page actions are recognised and nothing else of their scheme', () => {
  assert.deepEqual(navigationVerdict('ezrabot:retry', null), { kind: 'action', action: 'retry' });
  assert.deepEqual(navigationVerdict('ezrabot:quit', origin), { kind: 'action', action: 'quit' });
  assert.equal(pageAction('ezrabot:rm -rf'), null);
  assert.deepEqual(navigationVerdict('ezrabot:shell', origin), { kind: 'deny' });
});

test('window.open never makes an Electron window; only web links go to the browser', () => {
  assert.equal(windowOpenVerdict('https://connect.example.com/oauth', origin), 'external');
  assert.equal(windowOpenVerdict('http://example.com/', origin), 'external');
  for (const url of ['http://127.0.0.1:4318/', 'about:blank', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x',
    'mailto:a@example.com', 'ssh://example.com', 'https://user:secret@example.com/', 'vscode://file/etc']) {
    assert.equal(windowOpenVerdict(url, origin), 'deny', url);
  }
});

test('a subframe may only load an embedded visual or a document preview from the server', () => {
  for (const path of ['/api/messages/m_123/visuals/0?theme=light', '/api/messages/m-1/visuals/2?theme=dark',
    '/api/messages/m1/visuals/999', '/api/messages/m1/preview', '/api/versions/v1/preview', '/api/publications/p1/preview']) {
    assert.equal(subFrameNavigationVerdict(`${origin}${path}`, origin), 'allow', path);
  }
  for (const url of ['https://example.com/', 'https://example.com/api/messages/m1/visuals/0', 'http://localhost:4318/api/messages/m1/preview',
    'http://127.0.0.1:4317/api/messages/m1/visuals/0', 'https://127.0.0.1:4318/api/messages/m1/visuals/0',
    'http://user:secret@127.0.0.1:4318/api/messages/m1/visuals/0', 'javascript:alert(1)', 'data:text/html,<script>1</script>',
    'blob:http://127.0.0.1:4318/0b8f', 'blob:http://127.0.0.1:4318/api/messages/m1/preview', 'file:///etc/passwd', 'about:blank', 'about:srcdoc', 'ezrabot:retry', 'not a url']) {
    assert.equal(subFrameNavigationVerdict(url, origin), 'deny', url);
  }
  for (const path of ['/', '/api/view', '/api/commands', '/api/messages/m1/download', '/api/messages/m1/visuals/abc',
    '/api/messages/m1/visuals/1000', '/api/messages/m1/visuals/', '/api/messages/m1/visuals/0/', '/api/threads/t1/preview',
    '/api/messages/m1/visuals/../../api/view', '/api/messages/../view', '/api/messages/%2e%2e/view/visuals/0',
    '/api/messages/m1%2f..%2fview/visuals/0', '/api/messages/m%252f1/visuals/0', '/api/messages/m.1/preview',
    `/api/messages/${'a'.repeat(81)}/visuals/0`]) {
    assert.equal(subFrameNavigationVerdict(`${origin}${path}`, origin), 'deny', path);
  }
  assert.equal(subFrameNavigationVerdict(`${origin}/api/messages/m1/visuals/0`, null), 'deny', 'nothing is allowed while no server runs');
});

test('a redirect follows the rule of its frame: a sub-frame never lands outside the isolated routes', () => {
  assert.deepEqual(frameNavigationVerdict(`${origin}/api/view`, true, origin), { kind: 'allow' });
  assert.deepEqual(frameNavigationVerdict('ezrabot:retry', true, origin), { kind: 'action', action: 'retry' });
  assert.deepEqual(frameNavigationVerdict(`${origin}/api/messages/m1/visuals/0?theme=dark`, false, origin), { kind: 'allow' });
  for (const url of [`${origin}/api/view`, `${origin}/`, 'https://example.com/', 'ezrabot:retry']) {
    assert.deepEqual(frameNavigationVerdict(url, false, origin), { kind: 'deny' }, url);
  }
});
