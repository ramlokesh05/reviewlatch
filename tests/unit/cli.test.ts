/* 檔案用途：驗證 CLI 的離線、權限、多語系與審查寫入邊界；所在層：命令列測試；主要關聯：cli.ts。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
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
