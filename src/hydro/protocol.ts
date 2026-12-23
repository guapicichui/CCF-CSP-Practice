import { check, id, obj } from './errors';
import { DOMAIN } from '../parsing/problem';

export const ORIGIN = 'https://oj.shumeng.tech';
export const CPP20 = 'cc.cc20o2';

export function identity(data: Record<string, unknown>) {
  check(obj(data.current) && typeof data.current.uname === 'string' && data.current.uname);
  return { uid: id(data.current._id), name: data.current.uname };
}
export type Account = ReturnType<typeof identity>;

export function recordId(value: unknown) {
  check(typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value));
  return value;
}

// Hydro candidates. Unknown states never count towards a score.
const states: Record<number, string> = {
  0: '排队中', 1: '通过', 2: '答案错误', 3: '时间超限', 4: '内存超限',
  5: '输出超限', 6: '运行错误', 7: '编译错误', 8: '系统错误', 9: '已取消',
  10: '其他错误', 11: '被攻破', 20: '评测中', 21: '编译中', 22: '已分配',
  30: '已忽略', 31: '格式错误',
};

export function parseRecord(value: unknown, uid: number) {
  check(obj(value) && id(value.uid) === uid && value.domainId === DOMAIN && !value.contest, 'forbidden');
  const status = value.status;
  check(typeof status === 'number' && Number.isInteger(status));
  const state = !states[status] ? 'unknown' : [0, 20, 21, 22].includes(status) ? 'pending' : 'final';
  const score = typeof value.score === 'number' && Number.isFinite(value.score) && value.score >= 0
    && state === 'final' && ![8, 9, 10, 30].includes(status) ? value.score : undefined;
  return {
    rid: recordId(value._id), uid, docId: id(value.pid),
    status, label: states[status] ?? '未知状态', state, score,
    time: typeof value.time === 'number' ? value.time : undefined,
    memory: typeof value.memory === 'number' ? value.memory : undefined,
  };
}
export type Judgement = ReturnType<typeof parseRecord> & {
  details?: { label: string; status: string; score?: number; time?: number; memory?: number }[];
  compiler?: string;
};

export function parseDetail(value: unknown, uid: number): Judgement {
  const row = parseRecord(value, uid);
  check(obj(value));
  const details: NonNullable<Judgement['details']> = [];
  for (const [title, data] of [['子任务', value.subtasks], ['测试点', value.testCases]] as const) {
    if (!data || typeof data !== 'object') continue;
    for (const [index, part] of Object.entries(data)) {
      if (!obj(part)) continue;
      const key = typeof part.id === 'number' ? part.id : Array.isArray(data) ? Number(index) + 1 : index;
      details.push({
        label: title + ' ' + key,
        status: typeof part.status === 'number' ? states[part.status] ?? '未知' : '—',
        score: typeof part.score === 'number' ? part.score : undefined,
        time: typeof part.time === 'number' ? part.time : undefined,
        memory: typeof part.memory === 'number' ? part.memory : undefined,
      });
    }
  }
  const compiler = Array.isArray(value.compilerTexts)
    ? value.compilerTexts.filter(s => typeof s === 'string').join('\n') : undefined;
  return { ...row, details, compiler };
}

export function parseHistory(data: Record<string, unknown>, uid: number, page: number) {
  check(data.page === page && Array.isArray(data.rdocs));
  if (data.filterUidOrName != null) check(String(data.filterUidOrName) === String(uid));
  return data.rdocs.map(row => parseRecord(row, uid));
}
