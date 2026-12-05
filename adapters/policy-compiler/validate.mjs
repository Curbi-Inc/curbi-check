// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Curbi, Inc.
// Validation for compiled policies, three ways, and a compiled policy is returned only when all three agree:
//   1. validate_policy: the MCP tool itself (mcp/mcp-handler.mjs), called in process, so it is the same schema rules
//      and lint the public MCP runs, with the same checker;
//   2. the published JSON Schema (schemas/policy.v1.schema.json), checked by a small independent validator below;
//   3. example replies per rule, run through the checker: each rule must fire on a reply that breaks it.
// Browser-safe: the caller supplies runCheck (checker/check-api.js) and the schema object.
import { createMcpHandler } from '../../mcp/mcp-handler.mjs';
import { compile, examples } from './compiler.mjs';

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' };

export async function validatePolicy(policy, runCheck) {
  const handle = createMcpHandler({ runCheck, catalog: { documents: [] }, now: () => 0 });
  const res = await handle(new Request('https://curbi.io/api/mcp', { method: 'POST', headers: HEADERS,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'validate_policy', arguments: { policy } } }) }));
  const body = await res.json();
  if (res.status !== 200 || !body.result?.structuredContent) throw new Error(`validate_policy did not answer: HTTP ${res.status}`);
  return body.result.structuredContent;
}

// The subset of JSON Schema 2020-12 that policy.v1.schema.json uses. Returns a list of "path: problem" strings.
export function schemaErrors(value, schema, root = schema, path = 'policy') {
  const errs = [], s = schema.$ref ? resolve(root, schema.$ref) : schema, type = v => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
  if (s.type) { const t = type(value), want = s.type; if (!(t === want || (want === 'integer' && Number.isInteger(value)) || (want === 'number' && t === 'number' && Number.isFinite(value)))) return [`${path}: must be ${want}`]; }
  if (s.enum && !s.enum.includes(value)) errs.push(`${path}: must be one of ${s.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (s.minLength !== undefined && [...value].length < s.minLength) errs.push(`${path}: shorter than ${s.minLength}`);
    if (s.maxLength !== undefined && [...value].length > s.maxLength) errs.push(`${path}: longer than ${s.maxLength}`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(value)) errs.push(`${path}: does not match ${s.pattern}`);
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) errs.push(`${path}: below ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) errs.push(`${path}: above ${s.maximum}`);
    if (s.exclusiveMinimum !== undefined && value <= s.exclusiveMinimum) errs.push(`${path}: must be above ${s.exclusiveMinimum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) errs.push(`${path}: fewer than ${s.minItems} items`);
    if (s.maxItems !== undefined && value.length > s.maxItems) errs.push(`${path}: more than ${s.maxItems} items`);
    if (s.items) value.forEach((v, i) => errs.push(...schemaErrors(v, s.items, root, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    for (const k of s.required ?? []) if (!keys.includes(k)) errs.push(`${path}: missing ${k}`);
    if (s.maxProperties !== undefined && keys.length > s.maxProperties) errs.push(`${path}: more than ${s.maxProperties} properties`);
    for (const k of keys) {
      if (s.propertyNames) errs.push(...schemaErrors(k, s.propertyNames, root, `${path} key "${k}"`));
      if (s.properties?.[k]) errs.push(...schemaErrors(value[k], s.properties[k], root, `${path}.${k}`));
      else if (s.additionalProperties === false) errs.push(`${path}: unknown field ${k}`);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') errs.push(...schemaErrors(value[k], s.additionalProperties, root, `${path}.${k}`));
    }
  }
  if (s.oneOf && s.oneOf.filter(sub => schemaErrors(value, sub, root, path).length === 0).length !== 1) errs.push(`${path}: must match exactly one allowed form`);
  if (s.not && schemaErrors(value, s.not, root, path).length === 0) errs.push(`${path}: has a disallowed combination`);
  return errs;
}
function resolve(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  return ref.slice(2).split('/').reduce((o, k) => o[k], root);
}

// Compile, then validate. A result with errors never carries a policy.
export async function compileAndValidate(input, { runCheck, schema, answers, name } = {}) {
  return checkCompiled(compile(input, { answers, name }), { runCheck, schema });
}

// The three checks on any compiler result, however its input arrived (described, dropped, uploaded or built).
export async function checkCompiled(r, { runCheck, schema } = {}) {
  if (!r.policy) return { ...r, validation: null };
  const schemaProblems = schemaErrors(r.policy, schema);
  let lint;
  try { lint = await validatePolicy(r.policy, runCheck); } catch (e) { lint = { valid: false, errors: [String(e.message)], warnings: [] }; }
  const probes = lint.valid ? examples(r.policy, runCheck) : [];
  const validation = { validatePolicy: { valid: lint.valid, errors: lint.errors, warnings: lint.warnings ?? [] }, schema: { valid: schemaProblems.length === 0, errors: schemaProblems },
    examples: probes };
  if (!lint.valid || schemaProblems.length)
    return { ...r, status: 'rejected', policy: null, validation,
      flags: [...r.flags, { code: 'invalid_policy', message: `The compiled policy did not validate (${[...lint.errors, ...schemaProblems].slice(0, 3).join('; ')}), so it is not returned.` }] };
  const flags = [...r.flags,
    ...(lint.warnings ?? []).map(w => ({ code: `lint:${w.code}`, path: w.path, message: w.message })),
    ...probes.filter(p => !p.ok).map(p => ({ code: 'example_mismatch', message: `Example "${p.reply}" was expected to ${p.expect === 'pass' ? 'pass' : `give ${p.rule}`} but the checker returned ${p.got.length ? p.got.join(', ') : 'no findings'}.` }))];
  return { ...r, status: flags.length || r.questions.length ? 'compiled_with_flags' : 'compiled', flags, validation };
}
