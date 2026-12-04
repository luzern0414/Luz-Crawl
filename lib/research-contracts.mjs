import policy from '../data/research-policy.json' with {type:'json'};
import { CATALOG, canonicalURL, validateURL } from './platforms.mjs';

export {policy};
export const normalized = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
export function text(value, field, max=600) {
  if(typeof value!=='string' || !value.trim() || value.length>max) throw new Error(`${field} must be 1-${max} characters.`);
  return value.trim();
}
export function object(value, fields, label) {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const unknown=Object.keys(value).filter(key=>!fields.includes(key));
  if(unknown.length) throw new Error(`${label}: unknown fields ${unknown.join(', ')}.`);
}
export function list(value, label, max, min=0) {
  if(!Array.isArray(value) || value.length<min || value.length>max) throw new Error(`${label} requires ${min}-${max} items.`);
  return value;
}
export function integer(value, label, max, min=1) {
  if(!Number.isInteger(value) || value<min || value>max) throw new Error(`${label} requires an integer ${min}-${max}.`);
  return value;
}
export function questionIds(ids, questions) {
  list(ids,'question_ids',policy.max_questions,1);
  if(new Set(ids).size!==ids.length || ids.some(id=>!questions.some(q=>q.id===id))) throw new Error('Unknown or duplicate question_ids.');
  return [...ids];
}
export const taskKey = task => task.url ? `url:${canonicalURL(task.url)}` : `${normalized(task.platform)}:${normalized(task.query)}`;

export function validatePlan(input, state, platforms=CATALOG) {
  object(input,['topic','questions','tasks','memory_use','keywords'],'plan');
  if(input.topic!==undefined && input.topic!==state.topic) throw new Error('The original topic cannot change; begin a new task.');
  let questions=state.questions;
  if(input.questions) {
    questions=list(input.questions,'questions',policy.max_questions,1).map(q=>{
      object(q,['id','question','importance'],'question');
      const id=text(q.id,'question.id',40);
      if(!/^[a-z0-9_-]+$/i.test(id) || !['required','optional'].includes(q.importance)) throw new Error('Invalid question id or importance.');
      return {id,question:text(q.question,'question'),importance:q.importance};
    });
    if(new Set(questions.map(q=>q.id)).size!==questions.length || !questions.some(q=>q.importance==='required')) throw new Error('Questions need unique IDs and a required question.');
    if(state.questions.length && JSON.stringify(questions)!==JSON.stringify(state.questions)) throw new Error('Research questions are anchored; do not silently change the original scope.');
  }
  if(!questions.length) throw new Error('Provide semantic questions before planning searches.');
  const keywords=list(input.keywords || [],'keywords',24).map(k=>{
    object(k,['term','aliases','question_ids','reason'],'keyword');
    return {term:text(k.term,'keyword',100),aliases:list(k.aliases || [],'aliases',8).map(a=>text(a,'alias',100)),question_ids:questionIds(k.question_ids,questions),reason:text(k.reason,'keyword reason',300)};
  });
  const seen=new Set(state.rounds.flatMap(round=>round.tasks.map(taskKey))), ids=new Set(state.rounds.flatMap(r=>r.tasks.map(t=>t.id)));
  const tasks=list(input.tasks,'tasks',policy.max_tasks_per_round,1).map(t=>{
    object(t,['id','platform','query','url','question_ids','reason'],'task');
    const id=text(t.id,'task.id',60);
    if(!/^[a-z0-9_-]+$/i.test(id) || ids.has(id)) throw new Error('Duplicate or invalid task id.');
    ids.add(id);
    const task={id,question_ids:questionIds(t.question_ids,questions),reason:text(t.reason,'reason')};
    if(t.url) {
      if(t.query!==undefined || t.platform!==undefined) throw new Error('Use a URL or a query, not both.');
      task.url=validateURL(t.url).href;
    } else {
      const requested=normalized(text(t.platform,'platform',120));
      const site=platforms.find(p=>normalized(p.id)===requested || p.aliases?.some(a=>normalized(a)===requested));
      if(!site || !/^[a-z0-9][a-z0-9-]*$/.test(site.id)) throw new Error('Use a registered lowercase platform ID (letters, digits, hyphens); domains are not supported by research plans.');
      task.platform=site.id;
      task.query=text(t.query,'query',1000);
    }
    const key=taskKey(task);
    if(seen.has(key)) throw new Error('Duplicate query or URL; choose a new direction after reviewing evidence.');
    seen.add(key);return task;
  });
  const used=state.rounds.reduce((n,r)=>n+r.tasks.filter(t=>t.query).length,0);
  if(!state.rounds.length && !tasks.some(t=>t.query)) throw new Error('The first research round needs an explicit search query; use capture for URL-only work.');
  if(used+tasks.filter(t=>t.query).length>state.limits.max_queries) throw new Error('Search query budget exhausted.');
  const memory_use=list(input.memory_use || [],'memory_use',policy.recall_limit).map(row=>{
    object(row,['key','decision','reason'],'memory_use');
    if(!state.memory.matches.some(m=>m.key===row.key) || !['adopt','adapt','reject'].includes(row.decision)) throw new Error('Memory use must refer to recalled entries and an explicit decision.');
    return {key:row.key,decision:row.decision,reason:text(row.reason,'memory reason')};
  });
  return {questions,tasks,memory_use,keywords};
}

export function validateFeedback(input, state, round) {
  object(input,['round','assessments','learnings','note'],'feedback');
  if(input.round!==round.number) throw new Error('Feedback must name the current round.');
  const seen=new Set();
  const assessments=list(input.assessments,'assessments',500).map(a=>{
    object(a,['source_id','question_ids','relevance','quote','locator','reason','new_information'],'assessment');
    const source=round.sources.find(s=>s.id===a.source_id);
    if(!source || seen.has(a.source_id)) throw new Error('Unknown or duplicate source_id.');
    seen.add(a.source_id);
    if(!['relevant','partial','irrelevant'].includes(a.relevance) || typeof a.new_information!=='boolean') throw new Error('Invalid relevance or new_information.');
    const ids=questionIds(a.question_ids,state.questions);
    if(ids.some(id=>!source.question_ids.includes(id))) throw new Error('Assessment question must be anchored to its actual route.');
    const quote=text(a.quote,'quote',800);
    if(quote.length<12) throw new Error('A quote requires at least 12 characters.');
    return {source_id:a.source_id,question_ids:ids,relevance:a.relevance,quote,locator:text(a.locator,'locator',200),reason:text(a.reason,'reason'),new_information:a.new_information};
  });
  const learnings=list(input.learnings || [],'learnings',policy.max_learnings_per_round).map(l=>{
    object(l,['term','aliases','source_ids','reason'],'learning');
    const source_ids=list(l.source_ids,'source_ids',8,1);
    if(source_ids.some(id=>!assessments.some(a=>a.source_id===id && a.relevance==='relevant'))) throw new Error('Learnings require relevant reviewed source_ids.');
    return {term:text(l.term,'term',100),aliases:[...new Set(list(l.aliases || [],'aliases',8).map(a=>text(a,'alias',100)))],source_ids,reason:text(l.reason,'learning reason',300)};
  });
  // Validate evidence before reporting missing reviews, so a bad quote cannot hide behind omissions.
  return {round:input.round,assessments,learnings,note:input.note ? text(input.note,'note',600) : ''};
}

export function researchMetrics(state) {
  const identities=new Map(),groups=new Set(),covered=new Set(),queries=new Set();
  let order=0;
  for(const round of state.rounds) {
    for(const route of round.routes || []) if(route.search_performed) {
      const task=round.tasks.find(t=>t.id===route.id);
      if(task?.query) queries.add(normalized(task.query));
    }
    for(const a of round.feedback?.assessments || []) {
      const source=round.sources.find(s=>s.id===a.source_id);
      const keys=[`url:${canonicalURL(source.url)}`,...(source.body_sha256?[`body:${source.body_sha256}`]:[])];
      const matches=[...new Set(keys.map(key=>identities.get(key)).filter(Boolean))];
      const group=matches.shift() || {keys:new Set(),ratings:new Map()};
      groups.add(group);
      // URL revisions and mirrored content form one source, including transitive overlaps.
      for(const other of matches) {
        for(const key of other.keys) {group.keys.add(key);identities.set(key,group);}
        for(const [id,rating] of other.ratings) if(!group.ratings.has(id) || group.ratings.get(id).order<rating.order) group.ratings.set(id,rating);
        groups.delete(other);
      }
      for(const key of keys) {group.keys.add(key);identities.set(key,group);}
      for(const id of a.question_ids) group.ratings.set(id,{...a,order:++order});
    }
  }
  // Revisions update the same question only; a Q2 rejection cannot erase a Q1 judgment.
  for(const group of groups) for(const [id,a] of group.ratings) if(a.relevance==='relevant')covered.add(id);
  const rated=[...groups].map(g=>[...g.ratings.values()]);
  const relevant=rated.filter(rows=>rows.some(a=>a.relevance==='relevant')).length;
  const required=state.questions.filter(q=>q.importance==='required');
  return {reviewed_sources:rated.length,unique_relevant_sources:relevant,reviewed_relevance_rate:rated.length ? relevant/rated.length : null,
    coverage_rate:required.length ? required.filter(q=>covered.has(q.id)).length/required.length : 0,
    uncovered_questions:required.filter(q=>!covered.has(q.id)).map(q=>q.id),actual_queries:queries.size,
    new_information_sources:rated.filter(rows=>rows.some(a=>a.relevance==='relevant' && a.new_information)).length,
    quality_basis:'agent_review_of_verified_bodies; not an independent accuracy benchmark'};
}
