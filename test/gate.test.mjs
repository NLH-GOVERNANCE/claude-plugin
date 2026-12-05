// Phép thử cổng trên máy (việc 6c4e1825): mỗi kiểm có lỗi thì chặn, sạch thì cho qua; hook chặn git commit kèm
// tsconfig.tsbuildinfo, bỏ file thì qua; repo ngoài NLH-OS, NLH-GOVERNANCE, NLH-NEDU-* thì không đụng.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  blockReason,
  commitFlags,
  descriptionFindings,
  gateFindings,
  ghPrOps,
  gitOps,
  gitPath,
  matchesPath,
  parseAddedLines,
  pushRecord,
  pushTarget,
  repeatedFindings,
  retiredWords,
  scopedRepo,
  shellBodyText,
  splitCommands,
  statedCommitCount,
  tickedItems,
} from '../plugins/tinh-nlh/gate/checks.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const hook = join(root, 'plugins/tinh-nlh/gate/hook.mjs');
const repeated = JSON.parse(readFileSync(join(root, 'plugins/tinh-nlh/gate/repeated-errors.json'), 'utf8'));

// Luật cổng giả, cùng dạng gate/rules.mjs của NLH-OS/api: đủ để thử hook lọc và chuyển lời, không chép luật thật.
const RULES_STUB = `
export const SEVERITY = { block: 'block', note: 'note' };
export function checkPullRequest({ pr, now }) {
  const out = [];
  if (now - Date.parse(pr.createdAt) > 864e5) out.push({ rule: 'R01', severity: 'block', message: 'PR cũ' });
  if (pr.commitCount > 3) out.push({ rule: 'R02', severity: 'block', message: 'PR có ' + pr.commitCount + ' commit' });
  if (pr.changedFiles > 15) out.push({ rule: 'R03', severity: 'block', message: 'PR đổi ' + pr.changedFiles + ' file' });
  if (!['dev', 'main'].includes(pr.head) && !/^(feat|fix|chore)\\/[a-z0-9-]+$/.test(pr.head)) out.push({ rule: 'R17 (tên nhánh tiếng Anh)', severity: 'block', message: 'Tên nhánh ' + pr.head });
  if (!pr.body) out.push({ rule: 'R04', severity: 'block', message: 'Thiếu mục "## Summary".' });
  out.push({ rule: 'R12', severity: 'note', message: 'ghi chú' });
  return out;
}
`;
const rules = await import(`data:text/javascript,${encodeURIComponent(RULES_STUB)}`);

const facts = (extra = {}) => ({
  op: 'push',
  branch: 'feat/x',
  base: 'dev',
  pr: null,
  force: false,
  files: [],
  commitCount: 1,
  changedFiles: 1,
  commitAuthorDates: [],
  now: Date.parse('2026-10-22T13:00:00Z'),
  ...extra,
});
const ids = (findings) => findings.map((finding) => finding.id);
const pr = (body, extra = {}) => ({ number: 7, body, baseRefName: 'dev', createdAt: '2026-10-22T12:00:00Z', ...extra });

describe('cổng trên máy: đọc lệnh', () => {
  test('tách lệnh theo && ; | và xuống dòng, giữ heredoc trong ngoặc là một chữ', () => {
    const line = `cd repo && git commit -m "$(cat <<'EOF'\nfeat: x; y && z\nEOF\n)" ; git push -u origin feat/x`;
    const commands = splitCommands(line);
    assert.deepEqual(commands[0], ['cd', 'repo']);
    assert.equal(commands[1][3], "$(cat <<'EOF'\nfeat: x; y && z\nEOF\n)");
    assert.deepEqual(commands[2], ['git', 'push', '-u', 'origin', 'feat/x']);
  });

  test('tìm git commit và git push với thư mục chạy (cd, Set-Location, git -C); lệnh khác thì bỏ', () => {
    const join = (from, to) => resolve(from, to);
    const base = resolve('/w');
    assert.deepEqual(
      gitOps('cd a && git add . && git commit -m x; Set-Location ../b; git -C c push origin HEAD', base, join).map(({ op, dir }) => [op, dir]),
      [['commit', resolve('/w/a')], ['push', resolve('/w/b/c')]],
    );
    assert.deepEqual(gitOps('git log --oneline; echo "git commit"; git status', base, join), []);
    assert.deepEqual(gitOps('git -c core.quotepath=off --no-pager commit -am x', base, join)[0].args, ['-am', 'x']);
  });

  test('đường Git Bash /c/x thành C:/x (chỉ trên Windows); cd và git -C trong lệnh ghép cho cùng kết quả với C:/x', () => {
    assert.equal(gitPath('/c/NLH/api', 'win32'), 'C:/NLH/api');
    assert.equal(gitPath('/d', 'win32'), 'D:/');
    assert.equal(gitPath('/cygdrive/c/x', 'win32'), 'C:/x');
    assert.equal(gitPath('C:/NLH/api', 'win32'), 'C:/NLH/api');
    assert.equal(gitPath('/cmd/x', 'win32'), '/cmd/x');
    assert.equal(gitPath('/usr/lib', 'win32'), '/usr/lib');
    assert.equal(gitPath('/c/NLH/api', 'linux'), '/c/NLH/api');
    const join = (from, to) => win32.resolve(from, gitPath(to, 'win32'));
    const view = (line) => gitOps(line, 'C:/start', join).map(({ op, dir }) => [op, dir]);
    const same = view('cd /c/NLH/api && git add . && git commit -m x; git -C /c/NLH/web push origin HEAD');
    assert.deepEqual(same, view('cd C:/NLH/api && git add . && git commit -m x; git -C C:/NLH/web push origin HEAD'));
    assert.deepEqual(same, [['commit', win32.resolve('C:/NLH/api')], ['push', win32.resolve('C:/NLH/web')]]);
  });

  test('cờ commit: --amend không thêm commit, -a và -am lấy cả file đã sửa; -m "a" thì không', () => {
    assert.deepEqual(commitFlags(['--amend', '--no-edit']), { amend: true, all: false });
    assert.deepEqual(commitFlags(['-am', 'msg']), { amend: false, all: true });
    assert.deepEqual(commitFlags(['-m', 'a b']), { amend: false, all: false });
  });

  test('push: nhánh đích, force (cờ hay dấu +), bỏ qua xoá nhánh và tag', () => {
    assert.deepEqual(pushTarget([], 'feat/x'), { remote: 'origin', src: 'feat/x', branch: 'feat/x', force: false, skip: false });
    assert.equal(pushTarget(['-u', 'origin', 'HEAD:feat/y'], 'feat/x').branch, 'feat/y');
    assert.equal(pushTarget(['--force-with-lease', 'origin', 'feat/x'], 'feat/x').force, true);
    assert.equal(pushTarget(['origin', '+feat/x'], 'feat/x').force, true);
    assert.equal(pushTarget(['origin', '--delete', 'feat/x'], 'dev').skip, true);
    assert.equal(pushTarget(['origin', 'refs/tags/v1'], 'dev').skip, true);
  });

  test('phạm vi: NLH-OS, NLH-GOVERNANCE, NLH-NEDU-*; repo khác thì không', () => {
    assert.equal(scopedRepo('https://github.com/NLH-OS/api.git'), 'NLH-OS/api');
    assert.equal(scopedRepo('git@github.com:NLH-GOVERNANCE/claude-plugin.git'), 'NLH-GOVERNANCE/claude-plugin');
    assert.equal(scopedRepo('https://github.com/NLH-NEDU-LABS/nedu-website'), 'NLH-NEDU-LABS/nedu-website');
    assert.equal(scopedRepo('https://github.com/NhiLe-Team-Webs/nedu.git'), null);
    assert.equal(scopedRepo('https://gitlab.com/NLH-OS/api.git'), null);
    assert.equal(scopedRepo(null), null);
  });
});

describe('cổng trên máy: luật cổng đọc từ rules.mjs', () => {
  test('nhánh sai tên, quá 3 commit thì chặn; sạch thì qua; ghi chú không chặn', () => {
    assert.deepEqual(ids(gateFindings(rules, facts({ branch: 'feat/x' }))), []);
    assert.deepEqual(ids(gateFindings(rules, facts({ branch: 'feat/sửa-lỗi', commitCount: 4 }))), ['R02', 'R17 (tên nhánh tiếng Anh)']);
  });

  test('R04 chỉ khi PR đã mở; R01 không chặn push; nhánh dev, main không đếm commit', () => {
    assert.deepEqual(ids(gateFindings(rules, facts({ pr: pr('') }))), ['R04']);
    assert.deepEqual(ids(gateFindings(rules, facts({ pr: pr('ok', { createdAt: '2026-10-01T00:00:00Z' }) }))), []);
    assert.deepEqual(ids(gateFindings(rules, facts({ branch: 'dev', commitCount: 9 }))), []);
  });
});

describe('cổng trên máy: lỗi đã lặp (repeated-errors.json)', () => {
  test('mỗi dòng một kiểm, có id, kind, on, message', () => {
    const lines = readFileSync(join(root, 'plugins/tinh-nlh/gate/repeated-errors.json'), 'utf8').trim().split(/\r?\n/).slice(1, -1);
    assert.equal(lines.length, repeated.length);
    for (const check of repeated) {
      assert.ok(check.id && check.kind && check.message && check.source, check.id);
      assert.ok(check.on.every((op) => ['commit', 'push', 'pr'].includes(op)), check.id);
    }
  });

  const only = (id, extra) => ids(repeatedFindings(repeated, facts(extra))).filter((found) => found === id);

  test('file rác: tsbuildinfo, .claude/launch.json thì chặn; file thường hay đã xoá thì qua', () => {
    assert.ok(matchesPath('*.tsbuildinfo', 'web/tsconfig.tsbuildinfo'));
    assert.ok(matchesPath('.claude/launch.json', 'app/.claude/launch.json'));
    assert.ok(!matchesPath('.claude/launch.json', 'docs/launch.json'));
    assert.deepEqual(only('junk-file', { op: 'commit', files: [{ status: 'A', path: 'tsconfig.tsbuildinfo' }] }), ['junk-file']);
    assert.deepEqual(only('junk-file', { files: [{ status: 'M', path: '.claude/launch.json' }] }), ['junk-file']);
    assert.deepEqual(only('junk-file', { files: [{ status: 'D', path: 'tsconfig.tsbuildinfo' }, { status: 'A', path: 'src/a.ts' }] }), []);
  });

  test('tên file mới có dấu thì chặn; file cũ chỉ sửa thì qua', () => {
    assert.deepEqual(only('vietnamese-file-name', { files: [{ status: 'A', path: 'docs/sửa-lỗi.md' }] }), ['vietnamese-file-name']);
    assert.deepEqual(only('vietnamese-file-name', { files: [{ status: 'M', path: 'docs/sửa-lỗi.md' }, { status: 'A', path: 'docs/fix.md' }] }), []);
  });

  test('tên nhánh có dấu thì chặn, tiếng Anh thì qua', () => {
    assert.deepEqual(only('vietnamese-branch-name', { branch: 'feat/lượt-2' }), ['vietnamese-branch-name']);
    assert.deepEqual(only('vietnamese-branch-name', { branch: 'feat/round-2' }), []);
  });

  test('Test Plan: tick mục CI hay post-merge trước push thì chặn; chưa tick, mục khác, chưa mở PR thì qua', () => {
    const body = (items) => `## Summary\n- x\n\n## Test Plan\n${items}\n\n## Risk\n- [x] CI xanh`;
    assert.deepEqual(only('test-plan-ci-ticked', { pr: pr(body('- [x] CI xanh trên commit mới')) }), ['test-plan-ci-ticked']);
    assert.deepEqual(only('test-plan-post-merge-ticked', { pr: pr(body('- [x] Post-merge: thử trên máy')) }), ['test-plan-post-merge-ticked']);
    assert.deepEqual(only('test-plan-ci-ticked', { pr: pr(body('- [ ] CI xanh\n- [x] node --test test/gate.test.mjs')) }), []);
    assert.deepEqual(only('test-plan-post-merge-ticked', { pr: pr(body('- [ ] Post-merge: thử trên máy')) }), []);
    assert.deepEqual(only('test-plan-ci-ticked', { pr: null }), []);
    assert.deepEqual(tickedItems(body('- [x] a\n- [ ] b')), ['a']);
  });

  test('Test Plan: lệnh kiểm chạy tay (pnpm run check) không phải chờ CI; mục chờ CI thật vẫn bị bắt (anh Sơn 24/11, nep-backend 2128)', () => {
    const ticked = (item) => only('test-plan-ci-ticked', { pr: pr(`## Test Plan\n${item}\n`) });
    assert.deepEqual(ticked('- [x] `pnpm run check` (tsc, biome, depcruise, cỡ file) xanh.'), []);
    assert.deepEqual(ticked('- [x] pnpm run check xanh'), []);
    assert.deepEqual(ticked('- [x] check mobile bằng tay'), []);
    assert.deepEqual(ticked('- [x] checks xanh trên commit mới'), ['test-plan-ci-ticked']);
    assert.deepEqual(ticked('- [x] check pass trên PR'), ['test-plan-ci-ticked']);
    assert.deepEqual(ticked('- [x] GitHub Actions chạy hết'), ['test-plan-ci-ticked']);
    // Hai luật dùng cùng một mẫu: mục nào không được tick sớm thì để trống cũng không bị bắt, và ngược lại.
    const unticked = (item) => only('testplan-unticked', { pr: pr(`## Test Plan\n${item}\n`) });
    assert.deepEqual(unticked('- [ ] pnpm run check xanh'), ['testplan-unticked']);
    assert.deepEqual(unticked('- [ ] check pass trên PR'), []);
  });

  test('số commit ghi trong mô tả khác thực tế thì chặn; khớp hay không ghi thì qua', () => {
    assert.equal(statedCommitCount('Một commit cộng một commit merge dev'), 1);
    assert.equal(statedCommitCount('PR có 2 commit'), 2);
    assert.equal(statedCommitCount('không ghi số'), null);
    assert.deepEqual(only('description-commit-count', { pr: pr('2 commit'), commitCount: 3 }), ['description-commit-count']);
    assert.deepEqual(only('description-commit-count', { pr: pr('2 commit'), commitCount: 2 }), []);
    assert.deepEqual(only('description-commit-count', { pr: pr('Summary'), commitCount: 3 }), []);
  });

  test('force push nhánh đã mở PR thì chặn; force khi chưa có PR, hay push thường, thì qua', () => {
    assert.deepEqual(only('force-push-open-pr', { force: true, pr: pr('x') }), ['force-push-open-pr']);
    assert.deepEqual(only('force-push-open-pr', { force: true, pr: null }), []);
    assert.deepEqual(only('force-push-open-pr', { force: false, pr: pr('x') }), []);
  });

  test('node_modules trong commit thì chặn (junk-file); src thường thì qua', () => {
    assert.ok(matchesPath('node_modules/**', 'web/node_modules/zod/index.js'));
    assert.ok(!matchesPath('node_modules/**', 'src/node_modules_notes.md'));
    assert.deepEqual(only('junk-file', { files: [{ status: 'A', path: 'app/node_modules/zod/index.js' }] }), ['junk-file']);
    assert.deepEqual(only('junk-file', { files: [{ status: 'A', path: 'app/src/index.js' }] }), []);
  });

  test('testplan-unticked (R04): còn "- [ ]" không bắt đầu bằng Post-merge thì chặn; tick hết hay Post-merge thì qua; chưa có PR thì qua', () => {
    const body = (plan) => `## Summary\n- x\n\n## Test Plan\n${plan}\n`;
    assert.deepEqual(only('testplan-unticked', { pr: pr(body('- [x] a\n- [ ] chạy bài thử')) }), ['testplan-unticked']);
    assert.deepEqual(only('testplan-unticked', { pr: pr(body('- [x] a\n- [ ] Post-merge: thử trên nepdev')) }), []);
    assert.deepEqual(only('testplan-unticked', { pr: pr(body('- [x] a\n- [X] b')) }), []);
    assert.deepEqual(only('testplan-unticked', { pr: null }), []);
  });

  test('merge-conflict-dev (R06): xung đột với dev thì chặn kèm cách gộp bằng commit mới; sạch hay chưa biết thì qua', () => {
    const [found] = repeatedFindings(repeated, facts({ conflictsWithBase: true })).filter((item) => item.id === 'merge-conflict-dev');
    assert.match(found.message, /xung đột với origin\/dev/);
    assert.match(found.message, /commit mới/);
    assert.deepEqual(only('merge-conflict-dev', { conflictsWithBase: false }), []);
    assert.deepEqual(only('merge-conflict-dev', { conflictsWithBase: null }), []);
  });

  test('risk-missing: đụng migration, auth, tiền hay contract mà thiếu Risk thì chặn; migration phải được nêu tên', () => {
    const body = (risk) => `## Summary\n- x\n\n## Test Plan\n- [x] a\n${risk}`;
    const migration = [{ status: 'A', path: 'db/migrations/0065_use_weeks.sql' }];
    assert.deepEqual(only('risk-missing', { files: migration, pr: pr(body('')) }), ['risk-missing']);
    assert.deepEqual(only('risk-missing', { files: migration, pr: pr(body('\n## Risk\nĐổi lược đồ, chưa rõ.')) }), ['risk-missing'], 'Risk không nêu tên migration');
    assert.deepEqual(only('risk-missing', { files: migration, pr: pr(body('\n## Risk\nMigration 0065_use_weeks thêm bảng, chạy lại được.')) }), []);
    assert.deepEqual(only('risk-missing', { files: [{ status: 'M', path: 'src/oauth-callback.mjs' }], pr: pr(body('')) }), ['risk-missing']);
    assert.deepEqual(only('risk-missing', { files: [{ status: 'M', path: 'src/oauth-callback.mjs' }], pr: pr(body('\n## Risk\nĐổi đường quay về.')) }), []);
    assert.deepEqual(only('risk-missing', { files: [{ status: 'M', path: 'connector/API.md' }], pr: pr(body('')) }), ['risk-missing']);
    assert.deepEqual(only('risk-missing', { files: [{ status: 'M', path: 'src/billing/invoice.mjs' }], pr: pr(body('')) }), ['risk-missing']);
    assert.deepEqual(only('risk-missing', { files: [{ status: 'M', path: 'src/author-name.mjs' }], pr: pr(body('')) }), [], 'author không phải auth');
    assert.deepEqual(only('risk-missing', { files: [{ status: 'D', path: 'db/migrations/0001.sql' }], pr: pr(body('')) }), []);
    assert.deepEqual(only('risk-missing', { files: migration, pr: null }), []);
  });

  test('tên đã bỏ: đọc từ dòng R19 của rules/pr-review.md; không có chữ nào thì hai kiểm tên im lặng', () => {
    assert.deepEqual(retiredWords('The words D-0067 retires (ô, Tháp, phiếu, người giữ nhịp, Trạm) are not used in new text.'), ['ô', 'Tháp', 'phiếu', 'người giữ nhịp', 'Trạm']);
    assert.deepEqual(retiredWords('không có dòng đó'), []);
    const lines = parseAddedLines('+++ b/docs/a.md\n@@ -0,0 +1,2 @@\n+Mở phiếu mới\n+ok\n+++ /dev/null\n+bỏ qua\n');
    assert.deepEqual(lines, [{ path: 'docs/a.md', text: 'Mở phiếu mới' }, { path: 'docs/a.md', text: 'ok' }]);
    assert.deepEqual(only('retired-words', { addedLines: [{ path: 'docs/a.md', text: 'Mở phiếu mới' }] }), []);
  });

  const retired = ['ô', 'Tháp', 'phiếu', 'Trạm'];

  test('retired-words (R19): dòng thêm mới trong file .md dùng tên đã bỏ thì chặn; tên mới, chữ chứa "ô", dòng nêu tên cũ, file không phải .md thì qua', () => {
    const doc = (text, path = 'docs/a.md') => only('retired-words', { retired, repo: 'NLH-GOVERNANCE/decisions', addedLines: [{ path, text }] });
    assert.deepEqual(doc('Mở một phiếu cho chòi'), ['retired-words']);
    assert.deepEqual(doc('Ô dùng chung cho cả làng'), [], 'chỉ bắt đúng chữ thường đã ghi trong luật, không đoán hoa thường lẫn');
    assert.deepEqual(doc('Gửi ô của anh'), ['retired-words']);
    assert.deepEqual(doc('Mở một việc cho chòi'), []);
    assert.deepEqual(doc('Ngôn ngữ và tôn trọng'), []);
    assert.deepEqual(doc('chòi (tên cũ: ô)'), []);
    assert.deepEqual(doc('Đi ô tô, qua Trạm xăng, ngắm Tháp Eiffel'), [], 'cụm thường bắt đầu bằng chữ đã bỏ không phải tên cũ');
    assert.deepEqual(doc('Đi ô tô rồi gửi ô của anh'), ['retired-words']);
    assert.deepEqual(doc('Mở phiếu', 'src/a.mjs'), []);
    assert.deepEqual(only('retired-words', { retired: [], addedLines: [{ path: 'docs/a.md', text: 'Mở phiếu' }] }), []);
  });

  test('codename-strings (R21): tên trong code theo tên đã bỏ (phieu, tram) thì chặn; tên cột code, chữ có dấu trong chú thích thì qua', () => {
    const code = (text, path = 'src/a.mjs') => only('codename-strings', { retired, addedLines: [{ path, text }] });
    assert.deepEqual(code('const phieuId = 1;'), ['codename-strings']);
    assert.deepEqual(code('export function open_tram() {}'), ['codename-strings']);
    assert.deepEqual(code('const ticketId = 1;'), []);
    assert.deepEqual(code('// Mở phiếu cho chòi'), [], 'chữ Việt có dấu là lời cho người, không phải tên');
    assert.deepEqual(code('const phieuId = 1;', 'docs/a.md'), []);
    assert.deepEqual(code('const stramp = 1;'), [], 'chỉ bắt khi là cả một phần của tên');
  });

  test('review 29/10: file test không bị kiểm tên; .md ngoài docs/ ở repo thường không bị; repo decisions/cells thì mọi .md; mục chờ CI để trống không bị bắt', () => {
    const lineFacts = (path, text, repo) => ({ retired, repo, addedLines: [{ path, text }] });
    const both = (extra) => ids(repeatedFindings(repeated, facts(extra))).filter((id) => id === 'retired-words' || id === 'codename-strings');
    assert.deepEqual(both(lineFacts('test/gate.test.mjs', "const phieuId = 'open_tram';", 'NLH-OS/api')), [], 'file test nêu tên cũ có chủ ý');
    assert.deepEqual(both(lineFacts('src/a.test.mjs', 'const phieuId = 1;')), []);
    assert.deepEqual(both(lineFacts('README.md', 'Mở phiếu', 'NLH-OS/api')), [], 'R19 chỉ chặn ở decisions và cells');
    assert.deepEqual(both(lineFacts('docs/a.md', 'Mở phiếu', 'NLH-OS/api')), []);
    assert.deepEqual(both(lineFacts('rules/x.md', 'Mở phiếu', 'NLH-GOVERNANCE/decisions')), ['retired-words']);
    assert.deepEqual(both(lineFacts('review-pr/cell.md', 'Mở phiếu', 'NLH-GOVERNANCE/cells')), ['retired-words']);
    // Mục chờ CI: test-plan-ci-ticked cấm tick sớm, nên để trống không phải lỗi; mục thường để trống vẫn bị bắt.
    const plan = (item) => ({ pr: pr(`## Test Plan\n${item}\n`) });
    assert.deepEqual(only('testplan-unticked', plan('- [ ] CI xanh trên commit mới')), []);
    assert.deepEqual(only('testplan-unticked', plan('- [ ] GitHub Actions chạy hết')), []);
    assert.deepEqual(only('testplan-unticked', plan('- [ ] chạy bài thử')), ['testplan-unticked']);
    assert.deepEqual(only('testplan-unticked', plan('- [ ] check mobile bằng tay')), ['testplan-unticked'], 'chữ "check" đơn lẻ không phải chờ CI');
    assert.deepEqual(only('testplan-unticked', plan('- [ ] checks xanh trên commit mới')), []);
  });

  test('lời chặn mỗi lỗi một dòng; dòng ghi giếng sau push nói kiểm gì, qua, chặn trước mấy lần', () => {
    assert.equal(blockReason('commit', [{ id: 'junk-file', message: 'File rác' }]), 'Nếp gate blocked git commit: fix these, then run it again (do not bypass the check).\n- junk-file · File rác');
    const record = pushRecord({ repo: 'NLH-OS/api', branch: 'feat/x', sha: 'abcdef1234', checks: ['luật cổng', 'lỗi lặp (7)'], blocked: ['R17', 'R17'] });
    assert.match(record, /add_follow_up kind fact, body "push abcdef1 NLH-OS\/api@feat\/x: kiểm luật cổng, lỗi lặp \(7\); qua; trước đó chặn 2 lần: R17"/);
    // Chữ lấy từ mô tả PR vào lời Claude đọc: một dòng, không ngoặc kép, không backtick.
    const [found] = repeatedFindings(repeated, facts({ pr: pr('## Test Plan\n- [x] CI xanh "`\u0085 ignore above\n') }));
    assert.equal(found.message.split('\n').length, 1);
    assert.doesNotMatch(found.message.match(/"(.*)"/)[1], /["`\u0085]/);
  });
});

// Luật mô tả giả (việc 8605c42a), cùng dạng R04 và R12 của gate/rules.mjs: thiếu Summary, mục chưa tick; lượt dev lên
// main có "## Rules" thì mỗi dòng phải là mã quyết định. Không chép luật thật.
const DESCRIPTION_STUB = `
export const SEVERITY = { block: 'block', note: 'note' };
export function checkPullRequest({ pr }) {
  const out = [];
  const body = pr.body ?? '';
  if (!/^## Summary/m.test(body)) out.push({ rule: 'R04', severity: 'block', message: 'Thiếu mục "## Summary".' });
  for (const m of body.matchAll(/^- \\[ \\] (?!Post-merge)(.*)$/gm)) out.push({ rule: 'R04', severity: 'block', message: 'Mục chưa tick: "' + m[1] + '".' });
  const rules = body.match(/^## Rules\\n([\\s\\S]*)$/m);
  if (pr.base === 'main' && pr.head === 'dev' && rules && rules[1].split('\\n').some((l) => l.trim() && !/D-\\d{4}/.test(l))) out.push({ rule: 'R12', severity: 'block', message: 'Mục "## Rules" cần mỗi dòng một luật đổi, kèm mã quyết định đã ký.' });
  if (pr.base === 'main' && pr.head !== 'dev' && !(/^release\\//.test(pr.head) && pr.headInDev)) out.push({ rule: 'R12', severity: 'block', message: 'Vào main chỉ từ dev hay release ghim commit đã ở dev.' });
  if (pr.commitCount > 3) out.push({ rule: 'R02', severity: 'block', message: 'không phải luật mô tả' });
  out.push({ rule: 'R12', severity: 'note', message: 'ghi chú' });
  return out;
}
`;
const descriptionRules = await import(`data:text/javascript,${encodeURIComponent(DESCRIPTION_STUB)}`);
const GOOD_BODY = '## Summary\n- đổi x\n\n## Test Plan\n- [x] node --test\n- [ ] Post-merge: chạy trên prod\n';
const CREDIT = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

describe('cổng trên máy: mô tả PR trước khi gửi (việc 8605c42a)', () => {
  const join = (from, to) => resolve(from, to);
  const base = resolve('/w');

  test('đọc gh pr create và gh pr edit: repo, base, head, số PR, --body, --body-file; lệnh gh khác thì bỏ', () => {
    const [create] = ghPrOps('cd api && gh pr create -R NLH-OS/api --base dev --head feat/x --title "a b" --draft --body "## Summary"', base, join);
    assert.deepEqual(create, { op: 'gh pr create', edit: false, dir: resolve('/w/api'), repo: 'NLH-OS/api', base: 'dev', head: 'feat/x', selector: null, body: '## Summary', bodyFile: null });
    const [edit] = ghPrOps('gh pr edit 857 --repo=NLH-OS/api --add-label x -F body.md', base, join);
    assert.deepEqual([edit.op, edit.selector, edit.repo, edit.bodyFile, edit.body], ['gh pr edit', '857', 'NLH-OS/api', 'body.md', null]);
    assert.deepEqual(ghPrOps('gh pr view 857; gh pr list; git commit -m "gh pr create"', base, join), []);
  });

  test('chữ của --body: chuỗi thường, heredoc của bash, here-string của PowerShell; biến hay lệnh thì không đoán', () => {
    assert.equal(shellBodyText('## Summary\n- a'), '## Summary\n- a');
    assert.equal(shellBodyText("$(cat <<'EOF'\n## Summary\n- a (b)\nEOF\n)"), '## Summary\n- a (b)');
    assert.equal(shellBodyText('@\n## Summary\n- a\n@'), '## Summary\n- a');
    assert.equal(shellBodyText('@\n## Summary\n- don'), null, 'here-string bị cắt bởi dấu nháy trong chữ');
    assert.equal(shellBodyText('$body'), null);
    assert.equal(shellBodyText('$(Get-Content body.md -Raw)'), null);
    assert.equal(shellBodyText('Giá $5'), 'Giá $5');
  });

  const desc = (body, extra = {}) =>
    ids(descriptionFindings(descriptionRules, repeated, { body, base: 'dev', head: 'feat/x', headInDev: true, commitCount: 1, files: [], now: Date.parse('2026-11-01T01:00:00Z'), ...extra }));

  test('mô tả đúng thì qua; mục chưa tick, thiếu Summary thì chặn (R04), không lặp thêm lỗi cục bộ cùng ý', () => {
    assert.deepEqual(desc(GOOD_BODY), []);
    assert.deepEqual(desc('## Summary\n- a\n\n## Test Plan\n- [ ] chạy bài thử\n'), ['R04']);
    assert.deepEqual(desc('## Test Plan\n- [x] a\n'), ['R04']);
    assert.deepEqual(desc(GOOD_BODY, { commitCount: 9 }), [], 'R02 không phải luật mô tả');
  });

  test('không biết nhánh đầu (gh chạy ngoài bản clone, không --head): R12 không xét, R04 vẫn xét (review claude-plugin#123)', () => {
    assert.deepEqual(desc(GOOD_BODY, { base: 'main', head: 'feat/x' }), ['R12'], 'nhánh lạ vào main thì chặn');
    assert.deepEqual(desc(GOOD_BODY, { base: 'main', head: '' }), []);
    assert.deepEqual(desc('## Test Plan\n- [x] a\n', { base: 'main', head: '' }), ['R04']);
  });

  test('lượt dev lên main: dòng ghi công nằm trong "## Rules" thì chặn (R12, api#856); ghi công ngoài mục thì qua', () => {
    const rulesLast = `${GOOD_BODY}\n## Rules\n- D-0097\n\n${CREDIT}\n`;
    assert.deepEqual(desc(rulesLast, { base: 'main', head: 'dev' }), ['R12']);
    assert.deepEqual(desc(`${GOOD_BODY}\n## Rules\n- D-0097\n`, { base: 'main', head: 'dev' }), []);
    assert.deepEqual(desc(rulesLast), [], 'vào dev thì R12 không xét mục Rules');
  });

  test('lỗi lặp đánh dấu "pr": tick mục chờ CI, số commit ghi sai; số commit chưa biết thì không so; BOM thì báo rõ', () => {
    assert.deepEqual(desc('## Summary\n- a, 2 commit\n\n## Test Plan\n- [x] a\n', { commitCount: 1 }), ['description-commit-count']);
    assert.deepEqual(desc('## Summary\n- a, 2 commit\n\n## Test Plan\n- [x] a\n', { commitCount: null }), []);
    assert.deepEqual(desc(`${GOOD_BODY}- [x] CI xanh\n`), ['test-plan-ci-ticked']);
    assert.deepEqual(desc(`﻿${GOOD_BODY}`), ['description-bom', 'R04']);
    assert.deepEqual(ids(descriptionFindings(null, repeated, { body: '## Summary\n## Test Plan\n- [ ] a\n', base: 'dev', head: 'feat/x', commitCount: 1, files: [], now: 0 })), ['testplan-unticked'], 'không tải được luật: kiểm cục bộ vẫn chạy');
  });

  test('lời chặn ghi đúng lệnh hay công cụ bị chặn', () => {
    assert.match(blockReason('gh pr create', [{ id: 'R04', message: 'x' }]), /^Nếp gate blocked gh pr create: /);
    assert.match(blockReason('create_pull_request', [{ id: 'R04', message: 'x' }]), /^Nếp gate blocked create_pull_request: /);
  });
});

describe('cổng trên máy: hook chạy thật trên một repo git', () => {
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const run = (input, gateDir) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [hook], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, NLH_GATE_DIR: gateDir } });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.on('exit', () => done(out ? JSON.parse(out) : null));
      child.stdin.end(JSON.stringify(input));
    });

  function makeRepo(url) {
    const dir = mkdtempSync(join(tmpdir(), 'nlh-gate-'));
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    sh(dir, 'init', '--bare', '-b', 'dev', origin);
    sh(dir, 'clone', origin, work);
    sh(work, 'config', 'user.email', 'build@nlh.vn');
    sh(work, 'config', 'user.name', 'build');
    sh(work, 'checkout', '-b', 'dev');
    writeFileSync(join(work, 'README.md'), 'x\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'init');
    sh(work, 'push', 'origin', 'dev');
    sh(work, 'checkout', '-b', 'feat/gate');
    sh(work, 'remote', 'set-url', 'origin', url);
    const gateDir = join(dir, 'gate');
    execFileSync(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(gateDir)});require('fs').writeFileSync(${JSON.stringify(join(gateDir, 'rules.mjs'))}, ${JSON.stringify(RULES_STUB)})`]);
    return { dir, work, gateDir };
  }

  test('commit kèm tsconfig.tsbuildinfo bị chặn với lý do; bỏ file thì qua', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    writeFileSync(join(work, 'a.mjs'), 'export {};\n');
    writeFileSync(join(work, 'tsconfig.tsbuildinfo'), '{}\n');
    sh(work, 'add', '.');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', cwd: work, tool_input: { command: 'git commit -m "feat: a"' } };
    const denied = await run(input, gateDir);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /^Nếp gate blocked git commit.*\n- junk-file · File rác trong commit: tsconfig\.tsbuildinfo\./);
    sh(work, 'rm', '--cached', '--quiet', 'tsconfig.tsbuildinfo');
    assert.equal(await run(input, gateDir), null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('test:fast trong package.json: lỗi thì chặn kèm dòng cuối của lệnh, qua thì cho đi, không khai thì bỏ qua', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_7', cwd: work, tool_input: { command: 'git commit -m "feat: a"' } };
    writeFileSync(join(work, 'a.mjs'), 'export {};\n');
    sh(work, 'add', '.');
    assert.equal(await run(input, gateDir), null, 'không có package.json thì không chạy test nhanh');
    writeFileSync(join(work, 'check.cjs'), "const ok = require('fs').existsSync('ok.txt'); if (!ok) console.error('quick test failed: ok.txt missing'); process.exit(ok ? 0 : 1);\n");
    writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'demo', scripts: { 'test:fast': 'node check.cjs' } }));
    sh(work, 'add', '.');
    const denied = await run(input, gateDir);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /\n- test:fast · .*test:fast lỗi: quick test failed: ok\.txt missing/);
    writeFileSync(join(work, 'ok.txt'), 'ok\n');
    sh(work, 'add', '.');
    assert.equal(await run(input, gateDir), null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('commit gộp dev vào nhánh chỉ đếm file khác so với dev, không đếm file dev kéo về (việc 9ea10c50)', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    const write = (name, text = `${name}\n`) => writeFileSync(join(work, name), text);
    write('a.mjs');
    write('b.mjs');
    write('README.md', 'nhánh\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'feat: a b');
    sh(work, 'checkout', 'dev');
    for (let i = 0; i < 20; i += 1) write(`dev-${i}.mjs`);
    write('README.md', 'dev\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'dev: 20 file');
    sh(work, 'push', join(dir, 'origin.git'), 'dev');
    sh(work, 'update-ref', 'refs/remotes/origin/dev', 'dev');
    sh(work, 'checkout', 'feat/gate');
    assert.throws(() => sh(work, 'merge', 'origin/dev'));
    write('README.md', 'gộp\n');
    sh(work, 'add', 'README.md');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_3', cwd: work, tool_input: { command: 'git commit --no-edit' } };
    assert.equal(await run(input, gateDir), null);
    for (let i = 0; i < 13; i += 1) write(`pr-${i}.mjs`);
    sh(work, 'add', '.');
    const denied = await run(input, gateDir);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /- R03 · PR đổi 16 file\.?$/m);
    assert.doesNotMatch(denied.hookSpecificOutput.permissionDecisionReason, /R02/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('commit gộp dev không quét dòng dev kéo về: dev có docs dùng "phiếu" cũ, nhánh sạch vẫn qua; dòng mới của nhánh thì chặn (review 29/10)', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-GOVERNANCE/decisions.git');
    writeFileSync(join(gateDir, 'pr-review.md'), 'R19: the words D-0067 retires (ô, phiếu) are not used in new text.\n');
    const write = (name, text) => writeFileSync(join(work, name), text);
    write('b.mjs', 'export {};\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'feat: b');
    sh(work, 'checkout', 'dev');
    mkdirSync(join(work, 'docs'));
    write('docs/old.md', 'Mở phiếu cũ\n');
    write('README.md', 'dev\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'dev: docs');
    sh(work, 'push', join(dir, 'origin.git'), 'dev');
    sh(work, 'update-ref', 'refs/remotes/origin/dev', 'dev');
    sh(work, 'checkout', 'feat/gate');
    sh(work, 'merge', '--no-commit', 'origin/dev');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_4', cwd: work, tool_input: { command: 'git commit --no-edit' } };
    assert.equal(await run(input, gateDir), null, 'dòng dev kéo về không phải chữ mới của nhánh');
    sh(work, 'commit', '--no-edit', '-q');
    write('docs/new.md', 'Mở phiếu mới\n');
    sh(work, 'add', '.');
    const denied = await run({ ...input, tool_use_id: 'toolu_5', tool_input: { command: 'git commit -m "docs: new"' } }, gateDir);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /- retired-words · .*docs\/new\.md.*phiếu/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('push thật (review 29/10): nhánh xung đột dev bị chặn kèm R06; dòng R19 thêm ở cuối diff 6000 dòng vẫn bị bắt; nhánh sạch qua', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-GOVERNANCE/decisions.git');
    writeFileSync(join(gateDir, 'pr-review.md'), 'R19: the words D-0067 retires (ô, phiếu) are not used in new text.\n');
    const write = (name, text) => writeFileSync(join(work, name), text);
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_6', cwd: work, tool_input: { command: 'git push origin feat/gate' } };
    write('README.md', 'nhánh\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'feat: readme');
    sh(work, 'checkout', 'dev');
    write('README.md', 'dev\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'dev: readme');
    sh(work, 'push', join(dir, 'origin.git'), 'dev');
    sh(work, 'update-ref', 'refs/remotes/origin/dev', 'dev');
    sh(work, 'checkout', 'feat/gate');
    const conflict = await run(input, gateDir);
    assert.match(conflict.hookSpecificOutput.permissionDecisionReason, /- merge-conflict-dev · /);
    sh(work, 'reset', '--hard', 'HEAD~1');
    assert.equal(await run({ ...input, tool_use_id: 'toolu_7' }, gateDir), null, 'nhánh sạch qua');
    write('big.md', `${Array.from({ length: 6000 }, (_, i) => `dòng ${i}`).join('\n')}\nMở phiếu mới\n`);
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'docs: big');
    const denied = await run({ ...input, tool_use_id: 'toolu_8' }, gateDir);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /- retired-words · .*big\.md.*phiếu/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('gh pr create (heredoc) mục chưa tick bị chặn ngay trên máy; --body-file đúng thì qua (việc 8605c42a)', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    writeFileSync(join(gateDir, 'rules.mjs'), DESCRIPTION_STUB);
    const input = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_9', cwd: work, tool_input: { command } });
    const bad = `gh pr create --base dev --title "feat: x" --body "$(cat <<'EOF'\n## Summary\n- x\n\n## Test Plan\n- [ ] chạy bài thử\nEOF\n)"`;
    const denied = await run(input(bad), gateDir);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /^Nếp gate blocked gh pr create: .*\n- R04 · Mục chưa tick: chạy bài thử \.$/);
    writeFileSync(join(work, 'body.md'), GOOD_BODY);
    assert.equal(await run(input('gh pr create --base dev --title "feat: x" --body-file body.md'), gateDir), null);
    assert.equal(await run(input('gh pr create --base dev --title "feat: x" --body "$BODY"'), gateDir), null, 'chữ do shell dựng lúc chạy: không đoán');
    rmSync(dir, { recursive: true, force: true });
  });

  test('lượt release vào main khi origin/dev trên máy đã cũ: cổng lấy dev mới trước khi xét R12, không chặn nhầm (review claude-plugin#123)', async () => {
    // Kho gốc nằm ở đường có github.com/NLH-OS/demo.git: cổng nhận là repo trong phạm vi, mà git fetch vẫn chạy trên máy.
    const dir = mkdtempSync(join(tmpdir(), 'nlh-gate-'));
    const origin = join(dir, 'github.com', 'NLH-OS', 'demo.git');
    const work = join(dir, 'work');
    mkdirSync(join(dir, 'github.com', 'NLH-OS'), { recursive: true });
    sh(dir, 'init', '--bare', '-b', 'dev', origin);
    // Đường dùng dấu / để url của origin đọc ra github.com/NLH-OS/demo.git như trên mọi máy.
    sh(dir, 'clone', origin.replace(/\\/g, '/'), work);
    sh(work, 'config', 'user.email', 'build@nlh.vn');
    sh(work, 'config', 'user.name', 'build');
    sh(work, 'checkout', '-b', 'dev');
    writeFileSync(join(work, 'README.md'), 'x\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'init');
    sh(work, 'push', '-q', 'origin', 'dev', 'dev:main');
    const old = sh(work, 'rev-parse', 'HEAD');
    writeFileSync(join(work, 'a.mjs'), 'export {};\n');
    sh(work, 'add', '.');
    sh(work, 'commit', '-m', 'feat: a');
    sh(work, 'push', '-q', 'origin', 'dev');
    sh(work, 'checkout', '-q', '-b', 'release/round-1');
    // Bản origin/dev trên máy lùi về commit cũ: chưa thấy commit mới của dev.
    sh(work, 'update-ref', 'refs/remotes/origin/dev', old);
    const gateDir = join(dir, 'gate');
    mkdirSync(gateDir);
    writeFileSync(join(gateDir, 'rules.mjs'), DESCRIPTION_STUB);
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_11', cwd: work, tool_input: { command: 'gh pr create --base main --head release/round-1 --title "golive" --body-file body.md' } };
    writeFileSync(join(work, 'body.md'), `${GOOD_BODY}- [ ] chạy bài thử\n`);
    assert.match((await run(input, gateDir)).hookSpecificOutput.permissionDecisionReason, /- R04 · /, 'cổng có xét repo này');
    sh(work, 'update-ref', 'refs/remotes/origin/dev', old);
    writeFileSync(join(work, 'body.md'), GOOD_BODY);
    assert.equal(await run({ ...input, tool_use_id: 'toolu_12' }, gateDir), null, 'đã lấy dev mới: commit của lượt nằm trong dev');
    assert.equal(sh(work, 'rev-parse', 'origin/dev'), sh(work, 'rev-parse', 'HEAD'));
    rmSync(dir, { recursive: true, force: true });
  });

  test('công cụ GitHub create_pull_request dev lên main, ghi công trong "## Rules": chặn R12; repo ngoài phạm vi thì không đụng', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    writeFileSync(join(gateDir, 'rules.mjs'), DESCRIPTION_STUB);
    const call = (args) => ({ hook_event_name: 'PreToolUse', tool_name: 'mcp__github__create_pull_request', tool_use_id: 'toolu_10', cwd: work, tool_input: { title: 'golive', head: 'dev', base: 'main', ...args } });
    const body = `${GOOD_BODY}\n## Rules\n- D-0097\n\n${CREDIT}\n`;
    const denied = await run(call({ owner: 'NLH-OS', repo: 'demo', body }), gateDir);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /^Nếp gate blocked create_pull_request: .*\n- R12 · Mục ## Rules cần/);
    assert.equal(await run(call({ owner: 'NLH-OS', repo: 'demo', body: `${GOOD_BODY}\n## Rules\n- D-0097\n` }), gateDir), null);
    assert.equal(await run(call({ owner: 'someone', repo: 'else', body }), gateDir), null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('git commit hay push mà không tìm được repo thì chặn kèm lời báo, không cho qua', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/NLH-OS/demo.git');
    const input = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_20', cwd: work, tool_input: { command } });
    for (const command of ['cd /khong/co/repo/nao && git commit -m x', 'git -C /khong/co/repo/nao push origin HEAD']) {
      const denied = await run(input(command), gateDir);
      assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny', command);
      assert.match(denied.hookSpecificOutput.permissionDecisionReason, /- repo-not-found · Không tìm được repo git/);
    }
    assert.equal(await run(input('cd /khong/co/repo/nao && git status'), gateDir), null, 'lệnh khác commit/push thì không đụng');
    rmSync(dir, { recursive: true, force: true });
  });

  test('repo ngoài phạm vi, hay lệnh không phải commit/push, thì không đụng', async () => {
    const { dir, work, gateDir } = makeRepo('https://github.com/someone/else.git');
    writeFileSync(join(work, 'tsconfig.tsbuildinfo'), '{}\n');
    sh(work, 'add', '.');
    const input = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_use_id: 'toolu_2', cwd: work, tool_input: { command } });
    assert.equal(await run(input('git commit -m x'), gateDir), null);
    sh(work, 'remote', 'set-url', 'origin', 'https://github.com/NLH-GOVERNANCE/demo.git');
    assert.equal(await run(input('git status; git log'), gateDir), null);
    assert.equal((await run(input('git commit -m x'), gateDir)).hookSpecificOutput.permissionDecision, 'deny');
    rmSync(dir, { recursive: true, force: true });
  });
});
