/* 檔案用途：驗證 CLI 的離線、權限、多語系與審查寫入邊界；所在層：命令列測試；主要關聯：cli.ts。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
import { markdownCell, markdownHistory } from '../../src/markdown.ts';
import { auditHistory } from '../../src/history.ts';
import { BASE, fakeGitHub, HEAD } from '../fixtures.ts';

const config = 'examples/reviewlatch.json';

test('offline demo runs without authentication or network', () => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (s) => output.push(s))).toBe(0);
  expect(JSON.parse(output[0]!).decision.ready).toBe(true);
});

test.each(['en', 'zh', 'id'])('outputs an explicit blocked example in %s', (locale) => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/stale.json', '--locale', locale], undefined, (s) => output.push(s))).toBe(1);
  expect(output.join('\n')).not.toContain('undefined');
});

test('rejects mutation flags on read-only commands', () => {
  expect(() => parseArgs(['status', '7', '--repo', 'example/project', '--config', config, '--execute'])).toThrow();
  expect(() => parseArgs(['threads', '7', '--repo', 'example/project', '--config', config, '--execute'])).toThrow();
  expect(() => parseArgs(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply-ids', 'PRRT_2', '--execute'])).toThrow();
  expect(() => parseArgs(['check', '--config', config, '--snapshot', 'examples/ready.json', '--publish'])).toThrow();
});

test('publishing invalidates an older green status before collecting evidence', () => {
  const fake = fakeGitHub(); const output: string[] = [];
  const run = (args: string[]) => {
    if (args[0]!.includes('/reviews?')) throw new Error('private error detail');
    return fake.run(args);
  };
  expect(main(['gate', '7', '--repo', 'example/project', '--config', config, '--publish', '--json'], run, (s) => output.push(s))).toBe(2);
  expect(fake.calls.filter((a) => a.includes('POST'))).toHaveLength(1);
  expect(fake.calls.find((a) => a.includes('POST'))).toContain('state=pending');
  expect(output.join('')).not.toContain('private error detail');
});

test('review-post supports dry-run and execute modes via CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-review-post-'));
  try {
    const payloadFile = join(dir, 'payload.json');
    writeFileSync(
      payloadFile,
      JSON.stringify({
        prNumber: 7,
        round: 1,
        maxRounds: 3,
        headSha: HEAD,
        baseRef: 'main',
        mergeBaseSha: BASE,
        reviewerModel: 'reviewer-example',
        implementerModel: 'implementer-example',
        reviewerContext: 'clean-subagent',
        checkedAreas: ['tests'],
        verificationCommands: ['bun run test'],
        limitations: ['synthetic'],
        findings: [],
      }),
    );

    const dryOut: string[] = [];
    expect(
      main(
        ['review-post', '--input', payloadFile, '--repo', 'example/project', '--json'],
        () => { throw new Error('dry-run should not call GitHub'); },
        (s) => dryOut.push(s),
      ),
    ).toBe(0);
    expect(JSON.parse(dryOut[0]!).dryRun).toBe(true);

    const execOut: string[] = [];
    expect(
      main(
        ['review-post', '--input', payloadFile, '--repo', 'example/project', '--execute', '--json'],
        () => ({ html_url: 'https://github.com/example/project/pull/7#issuecomment-1' }),
        (s) => execOut.push(s),
      ),
    ).toBe(0);
    const parsed = JSON.parse(execOut[0]!);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.decision.action).toBe('clean');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('threads --resolve --reply supports dry-run and execute modes via CLI', () => {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'graphql' && (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads(')) {
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 5, comments: { nodes: [{ databaseId: 101 }] } }],
              },
            },
          },
        },
      };
    }
    if (args[0] === 'graphql') return { data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } };
    if (args[0]!.includes('/comments/101/replies')) return { html_url: 'https://github.com/example/project/pull/7#reply-1' };
    throw new Error(`Unexpected call: ${args.join(' ')}`);
  };

  const dryOut: string[] = [];
  expect(
    main(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply', 'Fixed', '--json'], run, (s) => dryOut.push(s)),
  ).toBe(0);
  expect(JSON.parse(dryOut[0]!).dryRun).toBe(true);
  expect(calls).toHaveLength(1);

  const execOut: string[] = [];
  expect(
    main(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply', 'Fixed', '--execute', '--json'], run, (s) => execOut.push(s)),
  ).toBe(0);
  const res = JSON.parse(execOut[0]!);
  expect(res.dryRun).toBe(false);
  expect(res.resolved).toEqual(['PRRT_1']);
  expect(res.replied).toHaveLength(1);
});

test('Markdown summary escapes untrusted text and strips controls', () => {
  const value = markdownCell('|<img>`\n![x](https://example.invalid)\u202e\x1b\x7f');
  expect(value).toContain('&#124;&#60;img&#62;&#96; ');
  for (const bad of ['|', '<', '>', '`', '\n', '\u202e', '\x1b', '\x7f', 'https:']) expect(value).not.toContain(bad);
});

test.each([
  ['en', 'Field', 'No merged pull requests found to audit'],
  ['zh', '欄位', '沒有找到可審計的已合併 PR'],
  ['id', 'Kolom', 'Tidak ditemukan PR tergabung untuk diaudit'],
] as const)('Markdown empty history and headers in %s', (locale, header, empty) => {
  const output = markdownHistory(auditHistory([], null), locale);
  expect(output).toContain(header);
  expect(output).toContain(empty);
  expect(output).toContain('| --- | --- |');
});

test('CLI Markdown status preserves ready/blocked and argument error exit codes', () => {
  const out: string[] = [];
  const write = (s: string) => out.push(s);
  const args = ['check', '--config', config, '--format', 'markdown', '--snapshot'];
  expect(main([...args, 'examples/ready.json'], undefined, write)).toBe(0);
  expect(out.at(-1)).toContain('Ready for the requested operation');
  expect(main([...args, 'examples/stale.json'], undefined, write)).toBe(1);
  expect(out.at(-1)).toContain('Blocked');
  expect(main([...args, 'examples/ready.json', '--json'], undefined, write)).toBe(2);
  expect(JSON.parse(out.at(-1)!).error).toBe('invalid');
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--format', 'xml'], undefined, write)).toBe(2);
});

test('CLI Markdown supports status, gate and audit-history without changing outcomes', () => {
  const outputs: string[] = [];
  const write = (s: string) => outputs.push(s);
  for (const command of ['status', 'gate']) {
    const args = [command, '7', '--repo', 'example/project', '--config', config];
    const baseline = main(args, fakeGitHub().run, write);
    expect(main([...args, '--format', 'markdown'], fakeGitHub().run, write)).toBe(baseline);
    expect(outputs.at(-1)).toContain('| Field | Value |');
  }
  const args = ['audit-history', '--snapshots', 'examples/history.json', '--config', config];
  const baseline = main(args, undefined, write);
  expect(main([...args, '--format', 'markdown'], undefined, write)).toBe(baseline);
  expect(outputs.at(-1)).toContain('| Field | Value |');
});
