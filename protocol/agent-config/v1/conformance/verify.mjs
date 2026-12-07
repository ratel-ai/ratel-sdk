#!/usr/bin/env node
// Reference verifier for the Ratel agent-config contract, v1.
//
// It checks agent-config-vectors.json, the file that the platform tests and both SDKs read:
//   - `variables`: the {{name}} variables of a text, each one time, in first-appearance order;
//   - `render`: the text with each variable that has a value replaced by it as it is, and the
//     variables without a value in `missing`;
//   - `responses`: each body is valid against ../schema/agent-config-response.schema.json.
// It also checks a few invalid bodies, so the schema cannot pass everything.
//
//   node protocol/agent-config/v1/conformance/verify.mjs     exits 1 on the first mismatch
//
// The README is normative. This file is a reference implementation of the variable rule,
// with Node built-ins only, and uses the JSON Schema validator of protocol/sandbox/v1.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validatorFor } from '../../../sandbox/v1/verify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const validate = validatorFor(join(HERE, '..', 'schema'));

// `{{name}}` with optional spaces inside the braces; a name is a letter or `_`, then word characters.
const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

// Each variable of `text`, one time, in the order it first appears.
export function promptVariables(text) {
  return [...new Set([...text.matchAll(VARIABLE)].map((match) => match[1]))];
}

// `text` with each variable that has a value replaced by the value as it is (never expanded
// again: a replacement function, so `$&` stays literal). A variable without a value stays as
// written and is listed in `missing`.
export function renderPrompt(text, values) {
  const missing = new Set();
  const rendered = text.replace(VARIABLE, (whole, name) => {
    if (Object.hasOwn(values, name)) return values[name];
    missing.add(name);
    return whole;
  });
  return { text: rendered, missing: [...missing] };
}

const VALID_PROMPT = {
  id: 'support-agent', name: 'support-agent', description: '', text: 'Hi {{name}}.', variables: ['name'], version: 1,
};
const VALID_MODEL = {
  id: 'support-agent', name: 'support-agent', description: '', provider: 'anthropic', model: 'claude-opus-5-5', settings: {}, version: 1,
};
const HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// Bodies the schema must refuse, with the JSON pointer of the first error.
const INVALID_BODIES = [
  { name: 'no models', path: '/models', body: { configVersion: HEX, prompts: [] } },
  { name: 'short configVersion', path: '/configVersion', body: { configVersion: 'abc', prompts: [], models: [] } },
  { name: 'prompt version 0', path: '/prompts/0/version', body: { configVersion: HEX, prompts: [{ ...VALID_PROMPT, version: 0 }], models: [] } },
  { name: 'prompt without text', path: '/prompts/0/text', body: { configVersion: HEX, prompts: [{ ...VALID_PROMPT, text: undefined }], models: [] } },
  { name: 'object setting', path: '/models/0/settings/stop', body: { configVersion: HEX, prompts: [], models: [{ ...VALID_MODEL, settings: { stop: { x: 1 } } }] } },
  { name: 'model without provider', path: '/models/0/provider', body: { configVersion: HEX, prompts: [], models: [{ ...VALID_MODEL, provider: undefined }] } },
];

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function run() {
  const vectors = JSON.parse(readFileSync(join(HERE, 'agent-config-vectors.json'), 'utf8'));
  const failures = [];
  for (const v of vectors.variables) {
    const got = promptVariables(v.text);
    if (!sameJson(got, v.expected)) failures.push(`variables ${JSON.stringify(v.text)}: got ${JSON.stringify(got)}`);
  }
  for (const v of vectors.render) {
    const got = renderPrompt(v.text, v.values);
    if (!sameJson(got, v.expected)) failures.push(`render ${JSON.stringify(v.text)}: got ${JSON.stringify(got)}`);
  }
  for (const v of vectors.responses) {
    const errors = validate('agent-config-response', v.body);
    if (errors.length > 0) failures.push(`response ${v.name}: ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    for (const prompt of v.body.prompts) {
      if (!sameJson(prompt.variables, promptVariables(prompt.text))) {
        failures.push(`response ${v.name}: prompt ${prompt.name} variables do not match its text`);
      }
    }
  }
  for (const v of INVALID_BODIES) {
    const body = JSON.parse(JSON.stringify(v.body));
    const errors = validate('agent-config-response', body);
    if (errors.length === 0) failures.push(`invalid ${v.name}: expected an error at ${v.path}, got valid`);
    else if (errors[0].path !== v.path) failures.push(`invalid ${v.name}: expected an error at ${v.path}, got ${errors[0].path}`);
  }
  const errorBody = { error: { code: 'not_found', message: 'Agent config is off for this project.' } };
  if (validate('error', errorBody).length > 0) failures.push('error: a valid error body fails');
  if (validate('error', { error: 'not_found' }).length === 0) failures.push('error: a string error passes');

  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f}`);
    process.exit(1);
  }
  console.log(
    `agent-config/v1: ${vectors.variables.length} variables, ${vectors.render.length} render, ` +
      `${vectors.responses.length} responses and ${INVALID_BODIES.length} invalid bodies pass`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
