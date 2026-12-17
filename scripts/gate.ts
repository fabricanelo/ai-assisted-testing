/** Runs the evidence gate on a finished run:  npx tsx scripts/gate.ts runs/<run-id> [agent-output-file] */
import { runGate } from '../src/gate/gate';
const [runDir, outputFile] = process.argv.slice(2);
if (!runDir) { console.error('usage: gate.ts <run-dir> [agent-output-file]'); process.exit(2); }
console.log(JSON.stringify(runGate(runDir, outputFile), null, 2));
// Integrity is not validity: say so wherever the gate result is read.
console.error('Note: passing the gate means the cited evidence is real and unchanged and the steps ran. It does not mean the finding is correct; that is decided in the human review.');
