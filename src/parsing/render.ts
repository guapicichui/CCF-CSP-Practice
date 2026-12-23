import katex from '@vscode/markdown-it-katex';
import { ORIGIN } from '../hydro/protocol';
import { markdown, Problem, samplesFromTokens } from './problem';

markdown.use(katex, { throwOnError: false, trust: false, strict: 'ignore', maxSize: 32, maxExpand: 1000 });
const escape = markdown.utils.escapeHtml;
const fence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, i, options, env, self) => {
  const tag = /^(input|output)(\d+)$/.exec(tokens[i]!.info.trim());
  const title = tag ? `<small>样例 ${tag[2]} · ${tag[1] === 'input' ? '输入' : '输出'}</small>` : '';
  return title + fence(tokens, i, options, env, self);
};
markdown.renderer.rules.image = (tokens, i) => {
  const token = tokens[i]!;
  const src = token.attrGet('src');
  return src ? `<img src="${escape(src)}" alt="${escape(token.content)}">`
    : '<span class="muted">[图片暂不可用，请查看原题]</span>';
};

export async function renderProblem(p: Problem, image: (url: string) => Promise<string>) {
  const url = ORIGIN + '/p/' + p.docId;
  // Only normalize the site's source notice. Arbitrary HTML remains escaped.
  const input = p.content.replace(/^\s*<blockquote class="note">([\s\S]*?)<\/blockquote>/, (_, note: string) =>
    '> ' + note.replace(/<a href="(https:\/\/[^"]+)">([^<]+)<\/a>/g, '[$2]($1)')
      .replace(/<\/?p>/g, '').replace(/\s*\n\s*/g, '') + '\n\n');
  const env = {};
  const tokens = markdown.parse(input, env);
  const parsed = samplesFromTokens(tokens);
  const loaded = new Map<string, string>();
  for (const token of tokens) {
    if (token.type !== 'inline') continue;
    // Hydro treats file:// as a problem attachment, never as a local file.
    if (token.content.includes('file://')) {
      const normalized = token.content.replace(/\]\(file:\/\/([^) \n]+)(?:\s+=\d*x\d*)?\)/g, '](' + url + '/file/$1)');
      token.children = [];
      markdown.inline.parse(normalized, markdown, env, token.children);
    }
    for (const child of token.children ?? []) {
      if (child.type !== 'image' && child.type !== 'link_open') continue;
      const attr = child.type === 'image' ? 'src' : 'href';
      const original = child.attrGet(attr) ?? '';
      child.attrSet(attr, '');
      try {
        const target = new URL(original, url + '/');
        if (target.protocol !== 'https:' || target.username || target.password) continue;
        if (child.type === 'image') {
          if (target.origin !== ORIGIN) continue;
          if (!loaded.has(target.href)) loaded.set(target.href, await image(target.href));
          child.attrSet('src', loaded.get(target.href)!);
        } else child.attrSet('href', target.href);
      } catch { /* display a placeholder, keeping the rest of the statement */ }
    }
  }
  const meta = [p.timeMs && p.timeMs + ' ms', p.memoryMiB && p.memoryMiB + ' MiB',
    p.language, ...(p.tags ?? [])].filter(Boolean).join('　·　');
  const warning = parsed.invalid.length ? `<p class="fail">样例编号重复或缺少配对，已跳过 ${parsed.invalid.join('、')}</p>` : '';
  const html = `<header><small>${escape(p.pid)}</small><h1>${escape(p.title)}</h1>
    <div>${escape(meta)}　 <a href="${url}">曙梦 OJ 原题 ↗</a></div></header>${warning}`
    + (p.content ? markdown.renderer.render(tokens, markdown.options, env) : '<p>题面尚未缓存，请联网后重新下载。</p>');
  return { html, ...parsed };
}
