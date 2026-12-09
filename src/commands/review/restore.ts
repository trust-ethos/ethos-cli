import { ReviewModerationCommand } from '../../lib/review-moderation.js';

export default class ReviewRestore extends ReviewModerationCommand {
  static description =
    'A review its author archived on chain, or one by a blocked user, stays archived. Give review ids, or --author for every review a profile wrote. Needs an admin’s key with the review moderation scope.';
  static examples = [
    '<%= config.bin %> <%= command.id %> 1139 --reason "Archived by mistake"',
    '<%= config.bin %> <%= command.id %> --author 56675 --reason "Archived by mistake"',
  ];
  static flags = ReviewModerationCommand.flags;
  static strict = false;
  static summary = 'Restore reviews a moderator archived (admins)';
  static usage = '<%= command.id %> [REVIEW_ID...] --reason <value> [--author <value>]';
  protected readonly action = 'restore';
}
