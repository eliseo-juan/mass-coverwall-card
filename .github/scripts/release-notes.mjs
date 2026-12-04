// Generates release notes between the previous stable tag and HEAD.
// Usage: node release-notes.mjs <previous-tag> [<head-ref>]
// Env:   GH_TOKEN, REPO (owner/name)
//
// Pull requests merged into main are listed. When a PR body says "Closes #N" /
// "Fixes #N" / "Resolves #N", each linked issue is listed with its title and a
// thanks to the person who reported it. PRs and direct commits without linked
// issues go under "Other changes".
import { execFileSync } from 'node:child_process';

const [previous = '', head = 'HEAD'] = process.argv.slice(2);
const repo = process.env.REPO;
if (!repo) throw new Error('REPO env var (owner/name) is required');
const owner = repo.split('/')[0];
const issueLink = (n) => `[#${n}](https://github.com/${repo}/issues/${n})`;
const prLink = (n) => `[#${n}](https://github.com/${repo}/pull/${n})`;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (path) =>
  JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8' }));

const range = previous && previous !== 'v0.0.0' ? `${previous}..${head}` : head;
const commits = git('log', range, '--first-parent', '--pretty=format:%H%x09%s')
  .split('\n').filter(Boolean).map((l) => {
    const [sha, ...rest] = l.split('\t');
    return { sha, subject: rest.join('\t') };
  });

const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi;
const issues = new Map();   // number -> { title, author, prs: Set }
const other = [];

for (const { subject } of commits) {
  const m = subject.match(/^Merge pull request #(\d+)/) || subject.match(/\(#(\d+)\)\s*$/);
  if (!m) { other.push(subject); continue; }
  const prNumber = Number(m[1]);
  let pr;
  try { pr = gh(`pulls/${prNumber}`); } catch { other.push(subject); continue; }
  const linked = new Set();
  for (const text of [pr.title, pr.body ?? '']) {
    for (const x of text.matchAll(CLOSES)) linked.add(Number(x[1]));
  }
  let found = 0;
  for (const n of linked) {
    try {
      const issue = gh(`issues/${n}`);
      if (issue.pull_request) continue;
      const entry = issues.get(n) ?? { title: issue.title, author: issue.user?.login, bot: issue.user?.type === 'Bot', prs: new Set() };
      entry.prs.add(prNumber);
      issues.set(n, entry);
      found++;
    } catch { /* issue not readable: ignore */ }
  }
  if (!found) other.push(`${pr.title} (${prLink(prNumber)})`);
}

// "REQ: Foo", "[feature request] foo", "Feature Request: foo" -> "Foo"
const cleanTitle = (t) => {
  const c = t.replace(/^\s*(?:\[[^\]]+\]|(?:feature request|request|req|feat|feature)\s*:)\s*/i, '').trim() || t;
  return c.charAt(0).toUpperCase() + c.slice(1);
};

const lines = [];
if (issues.size) {
  lines.push("## What's new", '');
  for (const [n, { title, author, bot, prs }] of [...issues].sort((a, b) => a[0] - b[0])) {
    const via = [...prs].map(prLink).join(', ');
    const thanks = author && !bot && author !== owner ? ` — thanks to @${author}` : '';
    lines.push(`- **${cleanTitle(title)}** (${issueLink(n)})${thanks} · via ${via}`);
  }
  lines.push('');
}
if (other.length) {
  lines.push(issues.size ? '## Other changes' : '## Changes', '');
  for (const s of other) lines.push(`- ${s}`);
  lines.push('');
}
if (!lines.length) lines.push('No notable changes.', '');
if (previous && previous !== 'v0.0.0') {
  lines.push(`**Full changelog**: https://github.com/${repo}/compare/${previous}...${head === 'HEAD' ? 'main' : head}`, '');
}
process.stdout.write(lines.join('\n'));
