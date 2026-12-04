import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateURL, sourceURL } from './platforms.mjs';
import { DEFAULT_OUTPUT, hash } from './archive.mjs';
import { createBrowserOperations } from './browser-operations.mjs';
import { OperationError, classifyFailure } from './failure.mjs';
import { VERSION, API_VERSION } from './version.mjs';

const fields = {
  read: ['selector', 'target', 'max_chars', 'offset', 'limit', 'text_offset', 'tables', 'row_offset', 'row_limit'], locate: ['selector', 'target', 'offset', 'limit'],
  click: ['selector', 'target', 'expect', 'method'], type: ['selector', 'target', 'text', 'expect', 'method'],
  select: ['selector', 'target', 'values', 'expect'], check: ['selector', 'target', 'checked', 'expect'], press: ['selector', 'target', 'key', 'expect'],
  form: ['selector', 'target', 'fields', 'expect'], submit: ['selector', 'target', 'submitter', 'expect'],
  scroll: ['selector', 'target', 'direction', 'amount', 'into_view', 'block', 'expect'],
  wait: ['ms'], wait_for: ['selector', 'target', 'condition', 'text', 'text_equals', 'value', 'checked', 'url', 'timeout_ms', 'interval_ms', 'stable'],
  screenshot: ['full_page'], extract: ['comments'],
  frames: [], hover: ['selector','target','expect'], drag: ['selector','target','to','mode','expect'], upload: ['selector','target','files','expect'],
};
for (const action of ['read','locate','click','type','form','submit','select','check','press','scroll','wait_for','hover','drag','upload']) fields[action].push('scope','ref','frame_id');
export const WRITE_ACTIONS = ['click', 'type', 'form', 'submit', 'select', 'check', 'press','hover','drag','upload'];
const writes = WRITE_ACTIONS;
export const PRESS_KEYS = ['Enter','Tab','Shift+Tab','Escape','Backspace','Delete','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Control+A','Space'];
const targetRoles = ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'form', 'heading', 'article', 'dialog'];
const text = (value, maximum = 1000) => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function validateTarget(step, required = false) {
  if (step.scope !== undefined && (!Array.isArray(step.scope) || step.scope.length > 8 || step.scope.some(item => !item || typeof item !== 'object' || Object.keys(item).length !== 1 || !['frame','shadow'].includes(Object.keys(item)[0]) || !text(Object.values(item)[0])))) throw new OperationError('invalid_action', 'Scope is at most 8 ordered {frame: selector} or {shadow: selector} entries.');
  if (step.selector !== undefined && !text(step.selector)) throw new OperationError('invalid_action', 'Invalid CSS selector.');
  if (step.ref !== undefined && (typeof step.ref !== 'string' || !/^@e[0-9a-f]{12}-[1-9][0-9]*$/.test(step.ref))) throw new OperationError('invalid_action','Use an element ref returned by read or locate.');
  if (step.frame_id !== undefined && !text(step.frame_id,200)) throw new OperationError('invalid_action','Use a frame_id returned by frames.');
  if (step.target !== undefined && (!step.target || Object.keys(step.target).some(key => !['role', 'name', 'exact'].includes(key)) || !targetRoles.includes(step.target.role) || step.target.name !== undefined && !text(step.target.name) || step.target.exact !== undefined && typeof step.target.exact !== 'boolean')) throw new OperationError('invalid_action', 'Target requires a supported role and optional accessible name.');
  const count = ['selector','target','ref'].filter(key=>step[key]!==undefined).length;
  if (count > 1 || required && count !== 1) throw new OperationError('invalid_action', 'Provide one selector, semantic target or observed element ref.');
}

// A wait URL is an absolute http(s) URL or a path relative to the current page (/, ? or #).
function lzExpectURL(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw new OperationError('invalid_action', 'expect.url must be a non-empty string.');
  if (/^[\/?#]/.test(value)) return value;
  try { validateURL(value); } catch { throw new OperationError('invalid_action', 'expect.url must be an absolute http(s) URL or a relative path starting with /, ? or #.'); }
  return value;
}

function validateCondition(value) {
  if (!value || Object.keys(value).some(key => !fields.wait_for.includes(key)) || value.condition !== undefined && !['visible', 'hidden', 'text', 'value', 'checked', 'url'].includes(value.condition)) throw new OperationError('invalid_action', 'Invalid wait condition.');
  if (value.checked !== undefined && typeof value.checked !== 'boolean' || value.condition==='checked' && value.checked===undefined) throw new OperationError('invalid_action','checked condition requires a boolean.');
  validateTarget(value, !value.url);
  if (value.url !== undefined) {
    lzExpectURL(value.url);
    if (value.selector || value.target || value.ref || value.condition && value.condition !== 'url' || ['text', 'text_equals', 'value', 'checked'].some(key => value[key] !== undefined)) throw new OperationError('invalid_action', 'A URL wait cannot also target an element.');
  }
  for (const key of ['text', 'text_equals', 'value']) if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 10000)) throw new OperationError('invalid_action', 'Invalid expected text/value.');
  if (value.condition === 'text' && value.text === undefined && value.text_equals === undefined || value.condition === 'value' && value.value === undefined || value.condition === 'url' && !value.url) throw new OperationError('invalid_action', 'Wait condition is missing its expected value.');
  for (const [key, min, max] of [['timeout_ms', 1, 30000], ['interval_ms', 1, 5000], ['stable', 1, 3]]) if (value[key] !== undefined && !integer(value[key], min, max)) throw new OperationError('invalid_action', `Invalid wait setting: ${key}.`);
}

export function validateActions(steps, allowWrite = false) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) throw new OperationError('invalid_action', 'Provide 1-20 browser actions.');
  for (const step of steps) {
    if (!step || !Object.hasOwn(fields, step.action)) throw new OperationError('invalid_action', 'Unsupported browser action.');
    if (Object.keys(step).some(key => key !== 'action' && !fields[step.action].includes(key))) throw new OperationError('invalid_action', `Unknown field for ${step.action}.`);
    if (writes.includes(step.action) && !allowWrite) throw new OperationError('authorization_required', 'Browser writes require --allow-write and user authorization for the target action.');
    validateTarget(step, writes.includes(step.action));
    if(step.action==='drag') {
      if(!step.to || Object.keys(step.to).some(key=>!['selector','target','ref','scope','frame_id'].includes(key))) throw new OperationError('invalid_action','Drag requires one destination target.');
      validateTarget(step.to,true);
      if(step.mode!==undefined && !['pointer','html5'].includes(step.mode)) throw new OperationError('invalid_action','Drag mode must be pointer or html5.');
    }
    if(step.action==='upload' && (!Array.isArray(step.files) || !step.files.length || step.files.length>20 || step.files.some(file=>!text(file,32767) || file.includes('\0')))) throw new OperationError('invalid_action','Upload requires 1-20 explicit local file paths.');
    if (step.action === 'type' && (typeof step.text !== 'string' || step.text.length > 10000)) throw new OperationError('invalid_action', 'Type requires text of at most 10000 characters.');
    if (step.method !== undefined && !['dom','native'].includes(step.method)) throw new OperationError('invalid_action', 'Method must be dom or native.');
    if (step.action === 'select' && (!Array.isArray(step.values) || !step.values.length || step.values.length > 100 || step.values.some(value => typeof value !== 'string' || value.length > 1000) || new Set(step.values).size !== step.values.length)) throw new OperationError('invalid_action', 'Select requires 1-100 distinct option values.');
    if (step.action === 'check' && typeof step.checked !== 'boolean') throw new OperationError('invalid_action', 'Check requires boolean checked.');
    if (step.action === 'press' && !PRESS_KEYS.includes(step.key)) throw new OperationError('invalid_action', 'Unsupported key; use the schema key list.');
    for (const [key, min, max] of [['offset',0,100000],['limit',1,200],['text_offset',0,1000000],['row_offset',0,100000],['row_limit',1,100]]) if (step[key] !== undefined && !integer(step[key],min,max)) throw new OperationError('invalid_action', `Invalid ${key}.`);
    if (step.tables !== undefined && typeof step.tables !== 'boolean') throw new OperationError('invalid_action', 'tables must be boolean.');
    if (step.action === 'scroll' && (!['up', 'down', 'left', 'right'].includes(step.direction || 'down') || !integer(step.amount ?? 600, 1, 5000) || step.into_view !== undefined && typeof step.into_view !== 'boolean' || step.into_view && !step.selector && !step.target && !step.ref || step.block !== undefined && !['start', 'center', 'end', 'nearest'].includes(step.block))) throw new OperationError('invalid_action', 'Invalid scroll direction, amount or target.');
    if (step.action === 'read' && step.max_chars !== undefined && !integer(step.max_chars, 1, 50000)) throw new OperationError('invalid_action', 'Invalid read character bound.');
    if (step.action === 'wait' && !integer(step.ms, 1, 30000)) throw new OperationError('invalid_action', 'Wait requires ms from 1 to 30000.');
    if (step.action === 'wait_for') validateCondition(Object.fromEntries(Object.entries(step).filter(([key]) => key !== 'action')));
    if (step.expect !== undefined) validateCondition(step.expect);
    if (step.submitter !== undefined && !text(step.submitter)) throw new OperationError('invalid_action', 'Invalid submitter selector.');
    for (const key of ['comments', 'full_page']) if (step[key] !== undefined && typeof step[key] !== 'boolean') throw new OperationError('invalid_action', `Invalid ${key}.`);
    if (step.action === 'form') {
      if (!Array.isArray(step.fields) || !step.fields.length || step.fields.length > 20) throw new OperationError('invalid_action', 'Form requires 1-20 fields.');
      for (const field of step.fields) {
        if (!field || Object.keys(field).some(key => !['selector', 'target', 'ref', 'value', 'checked'].includes(key))) throw new OperationError('invalid_action', 'Invalid form field.');
        validateTarget(field, true);
        if (field.value !== undefined ? typeof field.value !== 'string' || field.value.length > 10000 || field.checked !== undefined : typeof field.checked !== 'boolean') throw new OperationError('invalid_action', 'A form field needs one string value or boolean checked.');
      }
    }
  }
  return steps;
}

const targetSchema = { type: 'object', properties: { role: { enum: targetRoles }, name: { type: 'string', minLength: 1, maxLength: 1000 }, exact: { type: 'boolean' } }, required: ['role'], additionalProperties: false };
const properties = {
  selector: { type: 'string', minLength: 1, maxLength: 1000 }, target: targetSchema,
  ref: {type:'string',pattern:'^@e[0-9a-f]{12}-[1-9][0-9]*$'}, frame_id:{type:'string',minLength:1,maxLength:200},
  files:{type:'array',minItems:1,maxItems:20,items:{type:'string',minLength:1,maxLength:32767}},mode:{enum:['pointer','html5']},
  scope: { type:'array', maxItems:8, items:{ oneOf:['frame','shadow'].map(key => ({type:'object',required:[key],properties:{[key]:{type:'string',minLength:1,maxLength:1000}},additionalProperties:false})) } },
  method: { enum:['dom','native'] }, key: { enum:PRESS_KEYS }, checked: { type:'boolean' },
  values: { type:'array', minItems:1, maxItems:100, uniqueItems:true, items:{type:'string',maxLength:1000} },
  offset: { type:'integer',minimum:0,maximum:100000 }, limit: { type:'integer',minimum:1,maximum:200 }, text_offset:{type:'integer',minimum:0,maximum:1000000}, tables:{type:'boolean'},
  row_offset:{type:'integer',minimum:0,maximum:100000},row_limit:{type:'integer',minimum:1,maximum:100},
  text: { type: 'string', maxLength: 10000 }, text_equals: { type: 'string', maxLength: 10000 }, value: { type: 'string', maxLength: 10000 }, url: { type: 'string', format: 'uri' },
  direction: { enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 5000 },
  ms: { type: 'integer', minimum: 1, maximum: 30000 }, max_chars: { type: 'integer', minimum: 1, maximum: 50000 },
  timeout_ms: { type: 'integer', minimum: 1, maximum: 30000 }, interval_ms: { type: 'integer', minimum: 1, maximum: 5000 }, stable: { enum: [1, 2, 3] },
  condition: { enum: ['visible', 'hidden', 'text', 'value', 'checked', 'url'] }, block: { enum: ['start', 'center', 'end', 'nearest'] },
  into_view: { type: 'boolean' }, comments: { type: 'boolean' }, full_page: { type: 'boolean' }, submitter: { type: 'string', minLength: 1, maxLength: 1000 },
};
const targetChoices = ['selector','target','ref'].map(key=>({required:[key]}));
properties.to={type:'object',properties:Object.fromEntries(['selector','target','ref','scope','frame_id'].map(key=>[key,properties[key]])),additionalProperties:false,oneOf:targetChoices};
properties.expect = { type: 'object', properties: Object.fromEntries(fields.wait_for.map(key => [key, properties[key]])), additionalProperties: false };
properties.fields = { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { selector: properties.selector, target: targetSchema, ref:properties.ref, value: properties.value, checked: { type: 'boolean' } }, additionalProperties: false, allOf: [{ oneOf: targetChoices }, { oneOf: [{ required: ['value'] }, { required: ['checked'] }] }] } };
const conditionRules = [
  { if: { required: ['url'] }, then: { not: { anyOf: ['selector', 'target', 'ref', 'text', 'text_equals', 'value', 'checked'].map(key => ({ required: [key] })) }, properties: { condition: { const: 'url' } } }, else: { oneOf: targetChoices } },
  ...[['text', { anyOf: [{ required: ['text'] }, { required: ['text_equals'] }] }], ['value', { required: ['value'] }], ['checked', {required:['checked']}], ['url', { required: ['url'] }]].map(([condition, then]) => ({ if: { required: ['condition'], properties: { condition: { const: condition } } }, then })),
];
properties.expect.allOf = conditionRules;
export const ACTION_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'LuzCrawl browser actions v1', type: 'array', minItems: 1, maxItems: 20,
  items: { oneOf: Object.entries(fields).map(([action, keys]) => ({
    type:'object',required:['action',...({type:['text'],form:['fields'],wait:['ms'],select:['values'],check:['checked'],press:['key'],drag:['to'],upload:['files']}[action] || [])],
    properties:{action:{const:action},...Object.fromEntries(keys.map(key=>[key,properties[key]]))},additionalProperties:false,
    ...(action==='wait_for'?{allOf:conditionRules}:writes.includes(action)?{oneOf:targetChoices}:{not:{anyOf:[['selector','target'],['selector','ref'],['target','ref']].map(required=>({required}))}}),
  })) },
};

const blockedReasons = ['rate_limited', 'login_required', 'verification_required', 'access_denied', 'robots_disallowed'];

export async function executeActions(page, options) {
  const steps = validateActions(options.steps, options.allowWrite ?? options['allow-write']);
  const url = validateURL(options.url).href;
  const planHash = hash(JSON.stringify(steps)); const cursor = options.action_cursor ?? 0;
  if (!integer(cursor, 0, steps.length) || options.plan_sha256 && options.plan_sha256 !== planHash) throw new OperationError('plan_changed', 'The resumed action plan differs from its saved hash.');
  const operations = await createBrowserOperations(page, options);
  const results = [];
  const response = (status, stopReason, index, extra = {}) => ({ schema_version: 1, api_version: API_VERSION, version: VERSION, status, stop_reason: stopReason, url: sourceURL(url), attempted: results.length, completed_before: cursor, next_action_index: index, plan_sha256: planHash, results, execution: operations.summary(), ...extra });
  try { if (!options.current_page) await operations.navigate(url); }
  catch (error) { const failure = classifyFailure(error); return response(blockedReasons.includes(failure.code) ? 'blocked' : 'failed', failure.code, cursor, { error: failure.toJSON() }); }
  if (options.pending_verification) {
    const pending = options.pending_verification;
    let verified = false;
    if (pending.expect) {
      try { verified = (await operations.waitFor(pending.expect)).satisfied; } catch { /* Never replay a write with an unknown outcome. */ }
    }
    if (!verified) return response('failed', 'write_outcome_unknown', cursor, { pending_verification: pending, error: new OperationError('write_outcome_unknown', 'Inspect the previous write result manually before starting a new action plan.', { outcome_unknown: true }).toJSON() });
  }
  for (let index = cursor; index < steps.length; index++) {
    const step = steps[index]; const before = operations.policy.operations;
    let value;
    try {
      if (step.action === 'wait') { await operations.wait(step.ms); value = { waited_ms: step.ms }; }
      else if (step.action === 'wait_for') {
        value = await operations.waitFor(Object.fromEntries(Object.entries(step).filter(([key]) => key !== 'action')));
        if (!value.satisfied) throw new OperationError(value.gate || 'condition_timeout', value.gate ? 'The page needs user intervention or cooldown.' : 'Expected page condition was not observed before timeout.');
      } else if (step.action === 'extract') value = await operations.extract(step);
      else if (step.action === 'screenshot') {
        const file = path.resolve(options.out || DEFAULT_OUTPUT, 'raw/browser-actions', `${randomUUID()}.png`);
        await fs.mkdir(path.dirname(file), { recursive: true }); await operations.screenshot(file, Boolean(step.full_page)); value = { file };
      } else value = await operations.dom(step);
      if (value?.gate) throw new OperationError(value.gate, 'Page gate observed.');
      if (step.expect) {
        const expected = await operations.waitFor(step.expect);
        if (!expected.satisfied) throw new OperationError(expected.gate || 'condition_timeout', 'The action was dispatched once, but its expected effect was not observed.', { outcome_unknown: writes.includes(step.action) });
        value = { ...value, effect_verified: true, ...(value?.result ? { result: { ...value.result, effect_verified: true } } : {}) };
      }
      results.push({ index, action: step.action, status: 'done', operations: operations.policy.operations - before, value });
    } catch (error) {
      const failure = classifyFailure(error, { idempotent: !writes.includes(step.action) && step.action !== 'scroll' });
      if (failure.outcome_unknown && step.expect && ['transient_failure', 'write_outcome_unknown'].includes(failure.code)) {
        try {
          const expected = await operations.waitFor(step.expect);
          if (expected.satisfied) { results.push({ index, action: step.action, status: 'done', operations: operations.policy.operations - before, value: { effect_verified: true, completed_without_replay: true } }); continue; }
        } catch { /* Keep the original unknown write outcome. */ }
      }
      results.push({ index, action: step.action, status: 'failed', operations: operations.policy.operations - before, ...(value !== undefined ? { value } : {}), error: failure.message, failure: failure.toJSON() });
      if (failure.code === 'rate_limited') await operations.policy.noteFailure(operations.url, failure);
      const requiresUser = ['login_required', 'verification_required'].includes(failure.code);
      const pending = failure.outcome_unknown ? { index, action: step.action, expect: step.expect } : undefined;
      return response(blockedReasons.includes(failure.code) ? 'blocked' : 'failed', failure.code, failure.outcome_unknown ? index + 1 : index, { requires_user: requiresUser, handover_url: sourceURL(operations.url), pending_verification: pending, error: failure.toJSON() });
    }
  }
  return response('completed', 'browser_actions_complete', steps.length);
}

export async function readActions(options) {
  if ((options.steps !== undefined) === Boolean(options.file)) throw new OperationError('invalid_action', 'Provide exactly one --steps JSON or --file actions.json.');
  const steps = options.steps !== undefined ? typeof options.steps === 'string' ? JSON.parse(options.steps) : options.steps : JSON.parse(await fs.readFile(path.resolve(options.file), 'utf8'));
  return validateActions(steps, options.allowWrite ?? options['allow-write']);
}

export async function browserActions(page, options, operations) {
  return executeActions(page, { ...options, steps: await readActions(options), ...(operations ? { operations } : {}) });
}
