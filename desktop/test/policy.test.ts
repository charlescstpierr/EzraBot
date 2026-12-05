import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAppUrl, navigationVerdict, pageAction, windowOpenVerdict } from '../src/policy';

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
