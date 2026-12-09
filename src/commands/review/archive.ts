import { ReviewModerationCommand } from '../../lib/review-moderation.js';

export default class ReviewArchive extends ReviewModerationCommand {
  static description =
    'They leave feeds, stats and scores. The chain keeps them, and `ethos review restore` brings them back. Give review ids, or --author for every review a profile wrote. Needs an admin’s key with the review moderation scope.';
  static examples = [
    '<%= config.bin %> <%= command.id %> 1139 1140 --reason "Abusive reviews"',
    '<%= config.bin %> <%= command.id %> --author 56675 --reason "Abusive reviews"',
    '<%= config.bin %> <%= command.id %> --author 56675 --reason "Abusive reviews" --json',
  ];
  static flags = ReviewModerationCommand.flags;
  static strict = false;
  static summary = 'Archive abusive reviews in Ethos’s database (admins)';
  static usage = '<%= command.id %> [REVIEW_ID...] --reason <value> [--author <value>]';
  protected readonly action = 'archive';
}
