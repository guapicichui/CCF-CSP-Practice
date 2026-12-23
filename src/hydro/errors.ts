const messages = {
  auth: '登录已失效，请重新登录。',
  credentials: '登录失败，请检查账号、密码或额外验证要求。',
  challenge: '站点要求额外认证，当前客户端无法完成，请停止验证。',
  forbidden: '当前账号没有访问权限。',
  limited: '站点限制了请求频率，请稍后重试。',
  rejected: '站点拒绝了请求，请核对题目和账号。',
  protocol: '站点响应格式不兼容，无法确认操作结果。',
  offline: '网络连接失败，请检查网络后重试。',
  timeout: '访问曙梦 OJ 超时。',
  cancelled: '操作已取消。',
  changed: '账号、题目或源码已变化，请重新确认。',
  language: '无法确认该题支持 C++20 (cc.cc20o2)。',
  unknown: '提交结果未知。请先检查本人近期记录，不要重复提交。',
  busy: '已有提交正在处理。',
  workspace: '请选择受信任的本地工作区内的 C++ 源文件。',
  binding: '这个文件已经绑定到其他题目，请为当前题目选择不同的训练目录。',
  samples: '自定义样例缺少同名的 .in 或 .out 文件，请检查 samples 目录。',
  storage: '无法读写本地会话或记录，请检查 VS Code 存储。',
} as const;

export class HydroError extends Error {
  constructor(readonly kind: keyof typeof messages) {
    super(messages[kind]);
  }
}

export function check(value: unknown, kind: HydroError['kind'] = 'protocol'): asserts value {
  if (!value) throw new HydroError(kind);
}

export function obj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function id(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  check(typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
  return n;
}
