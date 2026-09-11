import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { looksTransient } from '../src/lark/transient.js';
import { listWikiChildren, createWikiChild, WikiError } from '../src/lark/wiki.js';
import { push } from '../src/lark/push.js';

const BOT_20008 = JSON.stringify(
  {
    ok: false,
    identity: 'bot',
    error: { type: 'api', subtype: 'unknown', code: 20008, message: 'The user does not exist.' },
  },
  null,
  2,
);

/**
 * Fake lark-cli that fails the first FAKE_FAIL_TIMES calls with FAKE_FAIL_BODY
 * (exit FAKE_FAIL_EXIT, default 1), then answers FAKE_OK_BODY. Every call bumps
 * a counter file so tests can assert how many attempts were made.
 */
function makeFlakyLark() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-lark-flaky-'));
  const bin = join(dir, 'lark');
  const counter = join(dir, 'count');
  writeFileSync(counter, '0');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const f = process.env.FAKE_COUNT_FILE;
const n = Number(fs.readFileSync(f, 'utf8')) + 1;
fs.writeFileSync(f, String(n));
if (n <= Number(process.env.FAKE_FAIL_TIMES || 0)) {
  process.stdout.write(process.env.FAKE_FAIL_BODY || '');
  process.exit(Number(process.env.FAKE_FAIL_EXIT ?? 1));
}
process.stdout.write(process.env.FAKE_OK_BODY || '');
process.exit(0);
`,
  );
  chmodSync(bin, 0o755);
  const calls = () => Number(readFileSync(counter, 'utf8'));
  const env = (o: Record<string, string>) => ({ ...process.env, FAKE_COUNT_FILE: counter, ...o });
  return { dir, bin, calls, env };
}

const LIST_OK = JSON.stringify({
  ok: true,
  data: {
    has_more: false,
    nodes: [{ node_token: 'N1', obj_token: 'D1', obj_type: 'docx', title: 'a', has_child: false }],
  },
});
const CREATE_OK = JSON.stringify({
  ok: true,
  data: { node_token: 'N2', obj_token: 'D2', obj_type: 'docx', title: 't' },
});

describe('looksTransient', () => {
  it('matches the bot 20008, rate limits and lock contention', () => {
    expect(looksTransient(BOT_20008)).toBe(true);
    expect(looksTransient('{"code":99991400,"msg":"request trigger frequency limit"}')).toBe(true);
    expect(
      looksTransient(
        "SDK returned an invalid JSON response: failed to parse TAT response (HTTP 429): invalid character 'r'",
      ),
    ).toBe(true);
    expect(looksTransient('{"code": 131009, "msg": "lock contention"}')).toBe(true);
  });

  it('leaves real errors alone', () => {
    expect(looksTransient('{"code": 131005, "message": "not found"}')).toBe(false);
    expect(looksTransient('{"code": 99991676, "msg": "permission denied"}')).toBe(false);
    expect(looksTransient('title mentions 20008 and HTTP 4290')).toBe(false);
  });
});

describe('wiki calls retry transient errors', () => {
  it('listWikiChildren survives two bot 20008 misses', () => {
    const f = makeFlakyLark();
    const env = f.env({ FAKE_FAIL_TIMES: '2', FAKE_FAIL_BODY: BOT_20008, FAKE_OK_BODY: LIST_OK });
    const kids = listWikiChildren('SPC', 'PARENT', f.bin, env);
    expect(kids.map((k) => k.nodeToken)).toEqual(['N1']);
    expect(f.calls()).toBe(3);
  });

  it('createWikiChild retries a 20008 reported on exit 0', () => {
    const f = makeFlakyLark();
    const env = f.env({
      FAKE_FAIL_TIMES: '1',
      FAKE_FAIL_EXIT: '0',
      FAKE_FAIL_BODY: BOT_20008,
      FAKE_OK_BODY: CREATE_OK,
    });
    expect(createWikiChild('SPC', 'PARENT', 't', f.bin, env).nodeToken).toBe('N2');
    expect(f.calls()).toBe(2);
  });

  it('does not retry a real error', () => {
    const f = makeFlakyLark();
    const env = f.env({
      FAKE_FAIL_TIMES: '9',
      FAKE_FAIL_BODY: '{"ok":false,"error":{"code":131005,"message":"not found"}}',
    });
    expect(() => listWikiChildren('SPC', 'PARENT', f.bin, env)).toThrow(WikiError);
    expect(f.calls()).toBe(1);
  });

  it('gives up after four retries', () => {
    const f = makeFlakyLark();
    const env = f.env({ FAKE_FAIL_TIMES: '99', FAKE_FAIL_BODY: BOT_20008 });
    expect(() => createWikiChild('SPC', 'PARENT', 't', f.bin, env)).toThrow(/20008/);
    expect(f.calls()).toBe(5);
  }, 10_000);
});

describe('push retries transient errors', () => {
  it('pushes after one bot 20008 miss', () => {
    const f = makeFlakyLark();
    const md = join(f.dir, 'doc.md');
    writeFileSync(md, '# t\n');
    const env = f.env({
      FAKE_FAIL_TIMES: '1',
      FAKE_FAIL_BODY: BOT_20008,
      FAKE_OK_BODY: JSON.stringify({ ok: true, data: { url: 'https://example.feishu.cn/docx/x' } }),
    });
    const r = push({ larkBin: f.bin, docToken: 'D1', mdPath: md, timeoutMs: 10_000, env } as any);
    expect(r.ok).toBe(true);
    expect(f.calls()).toBe(2);
  });
});
