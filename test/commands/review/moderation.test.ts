import { Command } from '@oclif/core';
import { runCommand } from '@oclif/test';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import type { ReviewModerationResult } from '../../../src/lib/api/echo-client.js';

import { saveCredential } from '../../../src/lib/config/credentials.js';
import { API_URL, captureLog, type FetchCall, keyInfo, mockFetch, useTempHome } from '../../helpers/auth.js';

const EMPTY: ReviewModerationResult = {
  changed: [],
  nextReviewId: null,
  notFound: [],
  scoresNotQueued: [],
  skipped: [],
  stillArchivedOnChain: [],
};

function sent(call: FetchCall): Record<string, unknown> {
  return JSON.parse(call.body ?? '');
}

describe('review archive and restore', () => {
  let temp: ReturnType<typeof useTempHome>;
  let api: ReturnType<typeof mockFetch>;
  let log: ReturnType<typeof captureLog>;
  let replies: { body?: unknown; status: number }[];

  beforeEach(() => {
    temp = useTempHome();
    log = captureLog();
    replies = [];
    api = mockFetch(() => replies.shift() ?? { body: EMPTY, status: 200 });
    saveCredential(API_URL, { ...keyInfo, scopes: ['moderation'], token: 'admin-key' });
  });

  afterEach(() => {
    api.restore();
    log.restore();
    temp.cleanup();
  });

  // runCommand joins its arguments and splits them again, so a reason with spaces is quoted.
  test('archives review ids once each, with the reason and the stored key', async () => {
    replies = [
      {
        body: { ...EMPTY, changed: [1, 3], notFound: [9], skipped: [{ reason: 'already_moderated', reviewId: 2 }] },
        status: 200,
      },
    ];

    const { error } = await runCommand(['review', 'archive', '1', '2', '3', '9', '3', '--reason=" Abusive reviews "']);

    expect(error).toBeUndefined();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].url).toBe(`${API_URL}/api/v2/admin/reviews/archive`);
    expect(api.calls[0].method).toBe('POST');
    expect(api.calls[0].headers['X-Ethos-Api-Key']).toBe('admin-key');
    expect(sent(api.calls[0])).toEqual({ reason: 'Abusive reviews', reviewIds: [1, 2, 3, 9] });
    expect(log.text()).toContain('Archived 2 reviews: #1, #3');
    expect(log.text()).toContain('already archived by a moderator');
    expect(log.text()).toContain('No review with id #9');
  });

  test('sends more than 500 review ids 500 at a time, after dropping repeats', async () => {
    const reviewIds = Array.from({ length: 501 }, (_, i) => String(i + 1));

    const { error } = await runCommand(['review', 'archive', ...reviewIds, '1', '501', '--reason', 'x']);

    expect(error).toBeUndefined();
    expect(api.calls.map((call) => (sent(call).reviewIds as number[]).length)).toEqual([500, 1]);
    expect(sent(api.calls[1]).reviewIds).toEqual([501]);
  });

  test('pages through an author’s reviews with the cursor, and prints them as one result', async () => {
    replies = [
      { body: { ...EMPTY, changed: [5, 10], nextReviewId: 10 }, status: 200 },
      { body: { ...EMPTY, changed: [15], nextReviewId: 20, skipped: [{ reason: 'not_indexed', reviewId: 20 }] }, status: 200 },
      { body: { ...EMPTY, changed: [25] }, status: 200 },
    ];

    const { error } = await runCommand(['review', 'archive', '--author', '56675', '-r', '"Abusive reviews"', '--json']);

    expect(error).toBeUndefined();
    expect(api.calls.map((call) => sent(call))).toEqual([
      { authorProfileId: 56_675, reason: 'Abusive reviews' },
      { afterReviewId: 10, authorProfileId: 56_675, reason: 'Abusive reviews' },
      { afterReviewId: 20, authorProfileId: 56_675, reason: 'Abusive reviews' },
    ]);
    expect(JSON.parse(log.text())).toEqual({
      ...EMPTY,
      changed: [5, 10, 15, 25],
      skipped: [{ reason: 'not_indexed', reviewId: 20 }],
    });
  });

  test('restores through the restore route, and names the reviews still archived on chain', async () => {
    replies = [{ body: { ...EMPTY, changed: [3], stillArchivedOnChain: [4] }, status: 200 }];
    process.env.ETHOS_API_KEY = 'env-key';

    const { error } = await runCommand(['review', 'restore', '3', '4', '--reason', '"Archived by mistake"']);

    expect(error).toBeUndefined();
    expect(api.calls[0].url).toBe(`${API_URL}/api/v2/admin/reviews/restore`);
    expect(api.calls[0].headers['X-Ethos-Api-Key']).toBe('env-key');
    expect(log.text()).toContain('Restored 1 review: #3');
    expect(log.text()).toContain('archived them on chain: #4');
  });

  test('when a later page fails, says what the earlier pages did and what the API said, and exits 1', async () => {
    replies = [
      { body: { ...EMPTY, changed: [5], nextReviewId: 5 }, status: 200 },
      { body: { code: 'FORBIDDEN', message: 'Admins only.' }, status: 403 },
    ];

    const { error } = await runCommand(['review', 'archive', '--author', '56675', '--reason', 'x']);

    expect(api.calls).toHaveLength(2);
    expect(log.text()).toContain('Archived 1 review: #5');
    expect(log.text()).toContain('Admins only.');
    expect(error?.oclif?.exit).toBe(1);
  });

  test('with --json, a later page failing leaves stdout one JSON object with the last cursor, and the error on stderr', async () => {
    replies = [
      { body: { ...EMPTY, changed: [5], nextReviewId: 5 }, status: 200 },
      { body: { code: 'FORBIDDEN', message: 'Admins only.' }, status: 403 },
    ];
    const stderr: string[] = [];
    const spy = spyOn(Command.prototype, 'logToStderr').mockImplementation((message?: string) => {
      stderr.push(message ?? '');
    });

    const { error } = await runCommand(['review', 'archive', '--author', '56675', '--reason', 'x', '--json']);
    spy.mockRestore();

    expect(JSON.parse(log.text())).toEqual({ ...EMPTY, changed: [5], nextReviewId: 5 });
    expect(stderr.join('\n')).toContain('Admins only.');
    expect(error?.oclif?.exit).toBe(1);
  });

  test.each([
    [['review', 'archive', '--reason', 'x'], 'Give the review ids'],
    [['review', 'archive', '1', '--author', '56675', '--reason', 'x'], 'not both'],
    [['review', 'archive', 'abc', '--reason', 'x'], 'isn’t a review id'],
    [['review', 'archive', '0', '--reason', 'x'], 'isn’t a review id'],
    [['review', 'archive', '2147483648', '--reason', 'x'], 'isn’t a review id'],
    [['review', 'archive', '9'.repeat(400), '--reason', 'x'], 'isn’t a review id'],
    [['review', 'archive', '--author', '2147483648', '--reason', 'x'], '2147483647'],
    [['review', 'archive', '1', '--reason="   "'], 'Give a reason'],
    [['review', 'archive', '1', '--reason', 'x'.repeat(501)], '500 characters'],
  ])('refuses %p before calling the API, and exits 2', async (argv, message) => {
    const { error } = await runCommand(argv);

    expect(error?.message).toContain(message);
    expect(error?.oclif?.exit).toBe(2);
    expect(api.calls).toHaveLength(0);
  });

  test('tells the person to log in when there is no key, and exits 1', async () => {
    temp.cleanup();
    temp = useTempHome();

    const { error } = await runCommand(['review', 'archive', '1', '--reason', 'x']);

    expect(log.text()).toContain('ethos login');
    expect(error?.oclif?.exit).toBe(1);
    expect(api.calls).toHaveLength(0);
  });
});
