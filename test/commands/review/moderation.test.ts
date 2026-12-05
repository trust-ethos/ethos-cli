import { runCommand } from '@oclif/test';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { ReviewModerationResult } from '../../../src/lib/api/echo-client.js';
import { saveCredential } from '../../../src/lib/config/credentials.js';
import { API_URL, captureLog, keyInfo, mockFetch, useTempHome } from '../../helpers/auth.js';

const RESULT: ReviewModerationResult = {
  changed: [1, 3],
  notFound: [9],
  skipped: [{ reason: 'already_archived_for_abuse', reviewId: 2 }],
};

describe('review archive and restore', () => {
  let temp: ReturnType<typeof useTempHome>;
  let api: ReturnType<typeof mockFetch>;
  let log: ReturnType<typeof captureLog>;
  let reply: { body?: unknown; status: number };

  beforeEach(() => {
    temp = useTempHome();
    log = captureLog();
    reply = { body: RESULT, status: 200 };
    api = mockFetch(() => reply);
    saveCredential(API_URL, { ...keyInfo, scopes: ['moderation'], token: 'admin-key' });
  });

  afterEach(() => {
    api.restore();
    log.restore();
    temp.cleanup();
  });

  // runCommand joins its arguments and splits them again, so a reason with spaces is quoted.
  test('archives review ids with the reason, sending the stored key', async () => {
    const { error } = await runCommand(['review', 'archive', '1', '2', '3', '9', '3', '--reason=" Abusive reviews "']);

    expect(error).toBeUndefined();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].url).toBe(`${API_URL}/api/v2/admin/reviews/archive`);
    expect(api.calls[0].method).toBe('POST');
    expect(api.calls[0].headers['X-Ethos-Api-Key']).toBe('admin-key');
    expect(JSON.parse(api.calls[0].body ?? '')).toEqual({ reason: 'Abusive reviews', reviewIds: [1, 2, 3, 9] });
    expect(log.text()).toContain('Archived 2 reviews: #1, #3');
    expect(log.text()).toContain('#2');
    expect(log.text()).toContain('already archived for abuse');
    expect(log.text()).toContain('No review with id #9');
  });

  test('archives every review an author wrote', async () => {
    const { error } = await runCommand(['review', 'archive', '--author', '56675', '-r', '"Abusive reviews"', '--json']);

    expect(error).toBeUndefined();
    expect(JSON.parse(api.calls[0].body ?? '')).toEqual({ authorProfileId: 56_675, reason: 'Abusive reviews' });
    expect(JSON.parse(log.text())).toEqual(RESULT);
  });

  test('restores through the restore route, and says why one stays archived', async () => {
    reply = { body: { changed: [], notFound: [], skipped: [{ reason: 'archived_on_chain', reviewId: 4 }] }, status: 200 };
    process.env.ETHOS_API_KEY = 'env-key';

    const { error } = await runCommand(['review', 'restore', '4', '--reason', '"Archived by mistake"']);

    expect(error).toBeUndefined();
    expect(api.calls[0].url).toBe(`${API_URL}/api/v2/admin/reviews/restore`);
    expect(api.calls[0].headers['X-Ethos-Api-Key']).toBe('env-key');
    expect(log.text()).toContain('Restored no reviews.');
    expect(log.text()).toContain('archived it on chain');
  });

  test.each([
    [['review', 'archive', '--reason', 'x'], 'Give the review ids'],
    [['review', 'archive', '1', '--author', '56675', '--reason', 'x'], 'not both'],
    [['review', 'archive', 'abc', '--reason', 'x'], 'isn’t a review id'],
    [['review', 'archive', '1', '--reason="   "'], 'Give a reason'],
    [['review', 'archive', '1', '--reason', 'x'.repeat(501)], '500 characters'],
  ])('refuses %p before calling the API, and exits 2', async (argv, message) => {
    const { error } = await runCommand(argv);

    expect(error?.message).toContain(message);
    expect(error?.oclif?.exit).toBe(2);
    expect(api.calls).toHaveLength(0);
  });

  test('needs --reason', async () => {
    const { error } = await runCommand(['review', 'archive', '1']);

    expect(error?.message).toContain('reason');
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

  test('on a 401 says the key needs the moderation scope', async () => {
    reply = { body: { code: 'UNAUTHORIZED', message: 'This API key does not have the moderation scope.' }, status: 401 };

    const { error } = await runCommand(['review', 'archive', '1', '--reason', 'x']);

    expect(log.text()).toContain('does not have the moderation scope');
    expect(log.text()).toContain('Admin review moderation only');
    expect(log.text()).toContain('ethos login');
    expect(error?.oclif?.exit).toBe(1);
  });

  test('on a 403 passes on what the API said', async () => {
    reply = { body: { code: 'FORBIDDEN', message: 'Review moderation isn’t turned on for your profile yet.' }, status: 403 };

    const { error } = await runCommand(['review', 'archive', '1', '--reason', 'x']);

    expect(log.text()).toContain('isn’t turned on for your profile');
    expect(log.text()).toContain('admins');
    expect(error?.oclif?.exit).toBe(1);
  });

  test('on a 404 for an author names the profile and the route, not a user search', async () => {
    reply = { body: { message: 'There is no profile 99999999.' }, status: 404 };

    const { error } = await runCommand(['review', 'archive', '--author', '99999999', '--reason', 'x']);

    expect(log.text()).toContain('There is no profile 99999999');
    expect(log.text()).toContain('/api/v2/admin/reviews/archive');
    expect(log.text()).not.toContain('user search');
    expect(error?.oclif?.exit).toBe(1);
  });
});
