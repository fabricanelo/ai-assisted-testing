/**
 * Human review helpers.
 *   npx tsx scripts/review.ts sheet runs/<run-id>                      -> review/review-sheet.md + reviews.template.json
 *   npx tsx scripts/review.ts apply runs/<run-id> <reviews.json>       -> validates and stores verdicts
 */
import { applyReviews, buildReviewSheet } from '../src/triage/review';
const [cmd, runDir, file] = process.argv.slice(2);
if (cmd === 'sheet' && runDir) { buildReviewSheet(runDir); console.log(`written to ${runDir}/review/`); }
else if (cmd === 'apply' && runDir && file) { const r = applyReviews(runDir, file); console.log(JSON.stringify(r, null, 2)); if (r.errors.length) process.exit(1); }
else { console.error('usage: review.ts sheet <run-dir> | review.ts apply <run-dir> <reviews.json>'); process.exit(2); }
