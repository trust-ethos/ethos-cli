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
const MAX_REVIEW_IDS = 500;
const MAX_REASON_LENGTH = 500;

const SKIP_REASONS: Record<ReviewModerationSkipReason, string> = {
  'already_archived_for_abuse': 'already archived for abuse',
  'archived_on_chain': 'its author archived it on chain, so it stays archived until they restore it',
  'author_blocked': 'its author is blocked',
  'not_archived_for_abuse': 'not archived for abuse',
  'not_indexed': 'not indexed yet, try again in a minute',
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

    let result: ReviewModerationResult;
    try {
      result = await new EchoClient({ apiUrl }).moderateReviews(resolved.credential.token, this.action, input);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      this.log(formatError(explain(error), flags.verbose));
      this.exit(1);
    }

    if (flags.json) {
      this.log(output(result));
      return;
    }

    this.log(formatResult(this.action, result));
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
      if (!/^\d+$/.test(arg) || Number(arg) < 1) this.error(`${arg} isn’t a review id.`, { exit: 2 });
      return Number(arg);
    });
    if (reviewIds.length > MAX_REVIEW_IDS) {
      this.error(`Give at most ${MAX_REVIEW_IDS} review ids at a time.`, { exit: 2 });
    }

    return { reason: trimmed, reviewIds: [...new Set(reviewIds)] };
  }
}

/** Says what a refusal means here: echo answers 401 for a key without the scope, and 403 for a profile that isn’t an admin. */
function explain(error: Error): Error {
  if (!(error instanceof APIError)) return error;

  if (error.statusCode === 401) {
    return new CLIError(error.message, 'UNAUTHORIZED', [
      'Your key needs the “Admin review moderation only” or “all” scope, and must still be valid.',
      'Try: ethos login, and pick that scope on the sign-in page',
    ]);
  }

  if (error.statusCode === 403) {
    return new CLIError(error.message, 'FORBIDDEN', [
      'Review moderation is for Ethos admins whose profile is in its feature gate.',
    ]);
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

  if (result.skipped.length > 0) {
    lines.push('', pc.yellow(`Skipped ${plural(result.skipped.length)}:`));
    for (const { reason, reviewId } of result.skipped) {
      lines.push(`  #${reviewId}  ${pc.dim(SKIP_REASONS[reason] ?? reason)}`);
    }
  }

  if (result.notFound.length > 0) {
    lines.push('', pc.yellow(`No review with id ${ids(result.notFound)}`));
  }

  return lines.join('\n');
}

function plural(count: number): string {
  return count === 1 ? '1 review' : `${count} reviews`;
}

function ids(reviewIds: number[]): string {
  return reviewIds.map((id) => `#${id}`).join(', ');
}
