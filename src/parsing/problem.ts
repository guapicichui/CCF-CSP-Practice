import MarkdownIt from 'markdown-it';
import { check, id, obj } from '../hydro/errors';

export const TRAINING = '68330d72efce6d5ac2765a62';
export const DOMAIN = 'system';
export const markdown = new MarkdownIt({ html: false });

export interface Problem {
  docId: number;
  pid: string;
  domainId: typeof DOMAIN;
  title: string;
  tags?: string[];
  difficulty?: number;
  content: string;
  language: string;
  langs?: string[];
  timeMs?: number;
  memoryMiB?: number;
}

export interface Training {
  chapters: { title: string; pids: number[] }[];
  problems: Map<number, Problem>;
  missing: number[];
}

function statement(detail: Record<string, unknown>, legacy: unknown) {
  const options: { language: string; content: string }[] = [];
  function add(language: unknown, content: unknown) {
    if (typeof content === 'string' && content.trim()) {
      options.push({ language: typeof language === 'string' ? language : '', content });
    }
  }
  if (Array.isArray(detail.statements)) {
    for (const item of detail.statements) if (obj(item)) add(item.lang, item.content);
  }
  if (typeof legacy === 'string' && !/^\s*\{/.test(legacy)) add('', legacy);
  else {
    let values = legacy;
    if (typeof legacy === 'string') {
      try { values = JSON.parse(legacy); } catch { values = undefined; }
    }
    if (obj(values)) for (const [lang, content] of Object.entries(values)) add(lang, content);
  }
  const chinese = options.filter(x => /^zh(?:$|[-_])/i.test(x.language));
  const best = chinese.length ? chinese : options;
  return best.find(x => x.language === detail.activeLang) ?? best.find(x => !x.language)
    ?? best[0] ?? { language: '', content: '' };
}

export function parseProblem(data: unknown): Problem {
  check(obj(data) && obj(data.pdoc));
  const p = data.pdoc;
  check(p.domainId === DOMAIN && typeof p.title === 'string' && p.title.trim());
  const docId = id(p.docId);
  const config = obj(p.config) ? p.config : {};
  return {
    docId, domainId: DOMAIN, title: p.title,
    tags: Array.isArray(p.tag) ? p.tag.filter((x): x is string => typeof x === 'string') : undefined,
    difficulty: typeof p.difficulty === 'number' ? p.difficulty : undefined,
    pid: typeof p.pid === 'string' && p.pid.trim() ? p.pid : String(docId),
    ...statement(data, p.content),
    langs: Array.isArray(config.langs) ? config.langs.filter((s): s is string => typeof s === 'string') : undefined,
    timeMs: typeof config.timeMin === 'number' ? config.timeMin : undefined,
    memoryMiB: typeof config.memoryMin === 'number' ? config.memoryMin : undefined,
  };
}

export function parseTraining(data: unknown): Training {
  check(obj(data) && obj(data.tdoc) && Array.isArray(data.tdoc.dag)
    && data.tdoc.dag.length && Array.isArray(data.pids) && obj(data.pdict));
  if (data.tdoc.domainId !== undefined) check(data.tdoc.domainId === DOMAIN);
  if (data.tdoc.docId !== undefined) check(data.tdoc.docId === TRAINING);
  const chapters = data.tdoc.dag.map(c => {
    check(obj(c) && typeof c.title === 'string' && Array.isArray(c.pids));
    return { title: c.title, pids: [...new Set(c.pids.map(id))] };
  });
  const referenced = new Set(chapters.flatMap(c => c.pids));
  const orphaned = [...new Set(data.pids.map(id))].filter(n => !referenced.has(n));
  if (orphaned.length) chapters.push({ title: '未分组', pids: orphaned });
  const all = new Set([...referenced, ...orphaned]);
  const missing = new Set(Array.isArray(data.missing) ? data.missing.map(id) : []);
  const problems = new Map<number, Problem>();
  for (const pdoc of Object.values(data.pdict)) {
    if (!obj(pdoc) || !pdoc.docId || pdoc.hidden) continue;
    const n = id(pdoc.docId);
    if (!all.has(n) || problems.has(n) || missing.has(n)) continue;
    problems.set(n, parseProblem({ pdoc }));
  }
  for (const n of all) if (!problems.has(n)) missing.add(n);
  check(problems.size || (Array.isArray(data.missing) && data.missing.length));
  return { chapters, problems, missing: [...missing] };
}

export interface Sample { number: string; input: string; output: string }

export function extractSamples(content: string) {
  return samplesFromTokens(markdown.parse(content, {}));
}

export function samplesFromTokens(tokens: ReturnType<typeof markdown.parse>) {
  const inputs = new Map<string, string>();
  const outputs = new Map<string, string>();
  const invalid = new Set<string>();
  for (const token of tokens) {
    if (token.type !== 'fence') continue;
    const match = /^(input|output)(\d+)$/.exec(token.info.trim());
    if (!match) continue;
    const key = match[2]!;
    const target = match[1] === 'input' ? inputs : outputs;
    if (target.has(key)) invalid.add(key);
    target.set(key, token.content);
  }
  const samples: Sample[] = [];
  for (const [number, input] of inputs) {
    const output = outputs.get(number);
    if (output === undefined) invalid.add(number);
    else if (!invalid.has(number)) samples.push({ number, input, output });
  }
  for (const key of outputs.keys()) if (!inputs.has(key)) invalid.add(key);
  return { samples, invalid: [...invalid] };
}
