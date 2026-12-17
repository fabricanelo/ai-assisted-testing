import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schemaDir = join(__dirname, '..', '..', 'schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const agentOutputSchema = JSON.parse(readFileSync(join(schemaDir, 'agent-output.schema.json'), 'utf8'));
const processedSchema = JSON.parse(readFileSync(join(schemaDir, 'processed-finding.schema.json'), 'utf8'));
ajv.addSchema(agentOutputSchema);
ajv.addSchema(processedSchema);

/** Validates a whole agent output document. */
export const validateAgentOutput: ValidateFunction = ajv.getSchema(agentOutputSchema.$id)!;
/** Validates one finding inside an agent output, so each finding can be judged on its own. */
export const validateAgentFinding: ValidateFunction = ajv.getSchema(`${agentOutputSchema.$id}#/properties/findings/items`)!;
/** Validates a processed finding (gate result and human review included). */
export const validateProcessed: ValidateFunction = ajv.getSchema(processedSchema.$id)!;

export function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
}
