import { Command, Flags } from '@oclif/core';
import pc from 'picocolors';

import {
  EchoClient,
  type ReviewModerationAction,
  type ReviewModerationInput,
  type ReviewModerationResult,
  type ReviewModerationSkipReason,
} from './api/echo-client.js';
import { resolveCredential } from './config/credentials.js';
import { loadConfig } from './config/index.js';
import { APIError, CLIError } from './errors/cli-error.js';
import { formatError } from './formatting/error.js';
import { output } from './formatting/output.js';

// What the API takes in one call: at most 500 review ids, and a reason of at most 500 characters.
const BATCH_SIZE = 500;
const MAX_REASON_LENGTH = 500;
// Review and profile ids are PostgreSQL int4s.
const MAX_ID = 2_147_483_647;

const SKIP_REASONS: Record<ReviewModerationSkipReason, string> = {
  'already_blocked': 'already archived for another reason, such as the block list',
  'already_moderated': 'already archived by a moderator',
  'author_blocked': 'its author is blocked',
  'not_indexed': 'not indexed yet, try again in a minute',
  'not_moderated': 'not archived by a moderator',
};

const DONE: Record<ReviewModerationAction, string> = { archive: 'Archived', restore: 'Restored' };

/**
 * `review archive` and `review restore`: the admin routes that archive abusive reviews in Ethos’s
 * database, and undo that. They take an admin’s key with the `moderation` or `all:all` scope.
 */
export abstract class ReviewModerationCommand extends Command {
  static flags = {
    author: Flags.integer({
      char: 'a',
      description: 'Every review this profile id wrote, instead of review ids',
      max: MAX_ID,
      min: 1,
    }),
    json: Flags.boolean({ char: 'j', description: 'Output as JSON' }),
    reason: Flags.string({
      char: 'r',
      description: 'Why, kept with each review’s history alongside your profile id',
      required: true,
    }),
    verbose: Flags.boolean({ char: 'v', description: 'Show detailed error information' }),
  };
  // The review ids are any number of arguments.
  static strict = false;

  protected abstract readonly action: ReviewModerationAction;

  async run(): Promise<void> {
    const { argv, flags } = await this.parse(this.constructor as typeof ReviewModerationCommand);
    const input = this.readInput(argv.map(String), flags.author, flags.reason);
    const { apiUrl } = loadConfig();

    const resolved = resolveCredential(apiUrl);
    if (!resolved) {
      this.log('You’re not signed in. Run: ethos login');
      this.exit(1);
    }

    const result = emptyResult();
    try {
      await moderate(new EchoClient({ apiUrl }), resolved.credential.token, { action: this.action, input }, result);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The calls before the error saved their changes, so say what they did. With --json, stdout stays one
      // JSON object, whose nextReviewId is where an author's run stopped, and the error goes to stderr.
      const message = formatError(explain(error), flags.verbose);
      if (flags.json) {
        if (!isEmpty(result)) this.log(output(result));
        this.logToStderr(message);
      } else {
        if (!isEmpty(result)) this.log(formatResult(this.action, result), '');
        this.log(message);
      }

      this.exit(1);
    }

    this.log(flags.json ? output(result) : formatResult(this.action, result));
  }

  /** Exits 2, as oclif does for bad usage, unless the input is review ids or an author, not both. */
  private readInput(args: string[], author: number | undefined, reason: string): ReviewModerationInput {
    const trimmed = reason.trim();
    if (!trimmed) this.error('Give a reason with --reason.', { exit: 2 });
    if (trimmed.length > MAX_REASON_LENGTH) {
      this.error(`Keep the reason to ${MAX_REASON_LENGTH} characters.`, { exit: 2 });
    }

    if (author !== undefined) {
      if (args.length > 0) this.error('Give review ids or --author, not both.', { exit: 2 });
      return { authorProfileId: author, reason: trimmed };
    }

    if (args.length === 0) this.error('Give the review ids, or --author with a profile id.', { exit: 2 });
    const reviewIds = args.map((arg) => {
      const id = /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
      if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ID) this.error(`${arg} isn’t a review id.`, { exit: 2 });
      return id;
    });

    return { reason: trimmed, reviewIds: [...new Set(reviewIds)] };
  }
}

/**
 * Calls the API once per 500 review ids, or once per page of an author’s reviews until the API says none
 * is left, adding each answer to `total`. The calls are one after another: each page’s cursor comes from
 * the last, and a failed call leaves `total` with what the calls before it saved.
 */
async function moderate(
  client: EchoClient,
  apiKey: string,
  { action, input }: { action: ReviewModerationAction; input: ReviewModerationInput },
  total: ReviewModerationResult,
): Promise<void> {
  if (input.reviewIds) {
    for (let i = 0; i < input.reviewIds.length; i += BATCH_SIZE) {
      const reviewIds = input.reviewIds.slice(i, i + BATCH_SIZE);
      // eslint-disable-next-line no-await-in-loop
      add(total, await client.moderateReviews(apiKey, action, { reason: input.reason, reviewIds }));
    }

    return;
  }

  let afterReviewId: number | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const page = await client.moderateReviews(apiKey, action, { ...input, afterReviewId });
    add(total, page);
    if (page.nextReviewId === null) return;
    if (afterReviewId !== undefined && page.nextReviewId <= afterReviewId) {
      throw new CLIError(`The API sent the cursor ${page.nextReviewId} again, so the command stopped.`, 'API_ERROR');
    }

    afterReviewId = page.nextReviewId;
  }
}

function emptyResult(): ReviewModerationResult {
  return { changed: [], nextReviewId: null, notFound: [], scoresNotQueued: [], skipped: [], stillArchivedOnChain: [] };
}

function isEmpty(result: ReviewModerationResult): boolean {
  return Object.values(result).every((value) => !Array.isArray(value) || value.length === 0);
}

function add(total: ReviewModerationResult, page: ReviewModerationResult): void {
  total.changed.push(...page.changed);
  total.nextReviewId = page.nextReviewId;
  total.notFound.push(...page.notFound);
  total.scoresNotQueued.push(...page.scoresNotQueued.filter((userkey) => !total.scoresNotQueued.includes(userkey)));
  total.skipped.push(...page.skipped);
  total.stillArchivedOnChain.push(...page.stillArchivedOnChain);
}

/**
 * Says what a refusal means here: echo answers 401 for a key without the scope, and 403 for a profile that isn’t an
 * admin. Its 401 says only “Something went wrong!”, so that one gets a message of its own.
 */
function explain(error: Error): Error {
  if (!(error instanceof APIError)) return error;

  if (error.statusCode === 401) {
    return new CLIError('Ethos didn’t accept your key for review moderation.', 'UNAUTHORIZED', [
      'Your key needs the “Admin review moderation only” or “all” scope, and must still be valid.',
      'Try: ethos login, and pick that scope on the sign-in page',
    ]);
  }

  if (error.statusCode === 403) {
    return new CLIError(error.message, 'FORBIDDEN', ['Review moderation is for Ethos admins.']);
  }

  return error;
}

export function formatResult(action: ReviewModerationAction, result: ReviewModerationResult): string {
  const lines: string[] = [];

  lines.push(
    result.changed.length > 0
      ? pc.green(`${DONE[action]} ${plural(result.changed.length)}: ${ids(result.changed)}`)
      : `${DONE[action]} no reviews.`,
  );

  if (result.stillArchivedOnChain.length > 0) {
    lines.push(
      '',
      pc.yellow(
        `Lifted the moderation on ${plural(result.stillArchivedOnChain.length)}, still archived because their authors archived them on chain: ${ids(result.stillArchivedOnChain)}`,
      ),
    );
  }

  if (result.skipped.length > 0) {
    lines.push('', pc.yellow(`Skipped ${plural(result.skipped.length)}:`));
    for (const { reason, reviewId } of result.skipped) {
      lines.push(`  #${reviewId}  ${pc.dim(SKIP_REASONS[reason] ?? reason)}`);
    }
  }

  if (result.notFound.length > 0) {
    lines.push('', pc.yellow(`No review with id ${ids(result.notFound)}`));
  }

  if (result.scoresNotQueued.length > 0) {
    lines.push(
      '',
      pc.yellow(
        `Couldn’t queue a score recalculation for ${result.scoresNotQueued.join(', ')}. Their scores stay stale until something recalculates them.`,
      ),
    );
  }

  return lines.join('\n');
}

function plural(count: number): string {
  return count === 1 ? '1 review' : `${count} reviews`;
}

function ids(reviewIds: number[]): string {
  return reviewIds.map((id) => `#${id}`).join(', ');
}
