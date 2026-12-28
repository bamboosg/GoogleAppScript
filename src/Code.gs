/**
 * Agent review code + tạo testcase.
 *
 * Luồng: GitHub Action (khi merge/push vào nhánh chính của repo bamboosg) gọi doPost với
 * {repo, before, after, ref}. doPost chỉ xếp hàng rồi trả lời ngay; processQueue chạy nền:
 * lấy thay đổi từ GitHub API, gửi Claude review và viết testcase, ghi vào Google Sheet.
 *
 * Không cần mã bí mật trong GitHub: trước khi chạy, script tự hỏi GitHub xem commit đó có thật,
 * thuộc chủ repo cho phép và đã nằm trên nhánh chính chưa; mỗi commit chỉ review một lần.
 *
 * Script Properties cần đặt (Project Settings → Script Properties):
 *   ANTHROPIC_API_KEY  khoá Claude API
 *   GITHUB_TOKEN       token GitHub chỉ đọc (Contents + Metadata, đủ cho repo private)
 * Tuỳ chọn:
 *   ALLOWED_OWNER      mặc định "bamboosg"
 *   CLAUDE_MODEL       mặc định "claude-sonnet-5-5"
 *   DRIVE_FOLDER_ID    thư mục chứa Sheet; bỏ trống thì tạo thư mục "Testcase review code"
 */

const PROPS = PropertiesService.getScriptProperties();
const MAX_PATCH_CHARS = 90000;
const MAX_JOBS_PER_RUN = 3;
const SUMMARY_SHEET = 'Tổng hợp';

function cfg_(key, fallback) {
  const v = PROPS.getProperty(key);
  return v === null || v === '' ? fallback : v;
}

// ---------- Nhận yêu cầu từ GitHub Action ----------

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'JSON không hợp lệ' });
  }
  const repo = String(body.repo || '');
  const after = String(body.after || body.sha || '');
  const owner = cfg_('ALLOWED_OWNER', 'bamboosg').toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/')[0].toLowerCase() !== owner) {
    return json_({ ok: false, error: 'Repo không được phép' });
  }
  if (!/^[0-9a-f]{40}$/i.test(after)) return json_({ ok: false, error: 'Thiếu SHA' });
  const before = /^[0-9a-f]{40}$/i.test(String(body.before || '')) ? String(body.before) : '';

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (PROPS.getProperty(doneKey_(repo, after))) return json_({ ok: true, skipped: 'đã review' });
    const queue = JSON.parse(PROPS.getProperty('QUEUE') || '[]');
    if (!queue.some((j) => j.repo === repo && j.after === after)) {
      queue.push({ repo: repo, before: before, after: after, ref: String(body.ref || ''), at: Date.now() });
      PROPS.setProperty('QUEUE', JSON.stringify(queue.slice(-50)));
    }
  } finally {
    lock.releaseLock();
  }
  scheduleSoon_();
  return json_({ ok: true, queued: true });
}

function doGet() {
  return json_({ ok: true, service: 'review-testcase', queue: JSON.parse(PROPS.getProperty('QUEUE') || '[]').length });
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doneKey_(repo, sha) {
  return 'DONE:' + repo.toLowerCase() + '@' + sha.toLowerCase();
}

function scheduleSoon_() {
  const pending = ScriptApp.getProjectTriggers().some(
    (t) => t.getHandlerFunction() === 'processQueue' && t.getEventType() === ScriptApp.EventType.CLOCK && t.getUniqueId() === PROPS.getProperty('SOON_TRIGGER')
  );
  if (pending) return;
  const t = ScriptApp.newTrigger('processQueue').timeBased().after(10 * 1000).create();
  PROPS.setProperty('SOON_TRIGGER', t.getUniqueId());
}

// ---------- Xử lý hàng đợi ----------

function processQueue() {
  // Xoá trigger chạy một lần vừa gọi hàm này (trigger 15 phút của setup thì giữ).
  const soon = PROPS.getProperty('SOON_TRIGGER');
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (t.getUniqueId() === soon) ScriptApp.deleteTrigger(t);
  });
  PROPS.deleteProperty('SOON_TRIGGER');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // đang có lượt khác chạy
  try {
    for (let i = 0; i < MAX_JOBS_PER_RUN; i++) {
      const queue = JSON.parse(PROPS.getProperty('QUEUE') || '[]');
      if (!queue.length) break;
      const job = queue.shift();
      PROPS.setProperty('QUEUE', JSON.stringify(queue));
      try {
        reviewJob_(job);
      } catch (err) {
        console.error('Review lỗi ' + job.repo + '@' + job.after + ': ' + err.stack);
        logRow_(job, { error: String(err.message || err) });
        // Thử lại tối đa 2 lần
        job.tries = (job.tries || 0) + 1;
        if (job.tries < 3) {
          const q2 = JSON.parse(PROPS.getProperty('QUEUE') || '[]');
          q2.push(job);
          PROPS.setProperty('QUEUE', JSON.stringify(q2));
        }
      }
    }
  } finally {
    lock.releaseLock();
  }
  if (JSON.parse(PROPS.getProperty('QUEUE') || '[]').length) scheduleSoon_();
}

function reviewJob_(job) {
  if (PROPS.getProperty(doneKey_(job.repo, job.after))) return;
  const repoInfo = gh_('/repos/' + job.repo);
  const branch = repoInfo.default_branch;
  // Commit phải đã nằm trên nhánh chính (identical hoặc behind so với nhánh chính).
  const cmp = gh_('/repos/' + job.repo + '/compare/' + encodeURIComponent(branch) + '...' + job.after);
  if (cmp.status !== 'identical' && cmp.status !== 'behind') {
    PROPS.setProperty(doneKey_(job.repo, job.after), 'skip-not-on-' + branch);
    return;
  }

  const change = collectChange_(job);
  if (!change.files.length) {
    PROPS.setProperty(doneKey_(job.repo, job.after), 'no-files');
    return;
  }
  const review = askClaude_(job, branch, change);
  const tab = writeReview_(job, change, review);
  logRow_(job, { change: change, review: review, tab: tab });
  PROPS.setProperty(doneKey_(job.repo, job.after), new Date().toISOString());
}

/** Lấy danh sách file đổi + patch: cả đợt push (before..after) nếu có, không thì commit cuối. */
function collectChange_(job) {
  let files;
  let commits;
  if (job.before && !/^0+$/.test(job.before)) {
    const c = gh_('/repos/' + job.repo + '/compare/' + job.before + '...' + job.after);
    files = c.files || [];
    commits = (c.commits || []).map((x) => ({ sha: x.sha, message: x.commit.message, author: x.commit.author.name }));
  } else {
    const c = gh_('/repos/' + job.repo + '/commits/' + job.after);
    files = c.files || [];
    commits = [{ sha: c.sha, message: c.commit.message, author: c.commit.author.name }];
  }
  let pr = null;
  try {
    const pulls = gh_('/repos/' + job.repo + '/commits/' + job.after + '/pulls');
    if (pulls && pulls.length) pr = { number: pulls[0].number, title: pulls[0].title, body: (pulls[0].body || '').slice(0, 4000), url: pulls[0].html_url };
  } catch (err) {
    // Không có PR (push thẳng) thì bỏ qua
  }
  let budget = MAX_PATCH_CHARS;
  const out = files.map((f) => {
    let patch = f.patch || '';
    if (patch.length > budget) patch = patch.slice(0, Math.max(0, budget)) + '\n…(cắt bớt)';
    budget -= patch.length;
    return { filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: patch };
  });
  return { files: out, commits: commits, pr: pr, url: 'https://github.com/' + job.repo + '/commit/' + job.after };
}

// ---------- Claude ----------

function askClaude_(job, branch, change) {
  const key = cfg_('ANTHROPIC_API_KEY', '');
  if (!key) throw new Error('Chưa đặt ANTHROPIC_API_KEY trong Script Properties');
  const diffText = change.files
    .map((f) => '### ' + f.filename + ' (' + f.status + ', +' + f.additions + ' -' + f.deletions + ')\n' + (f.patch || '(không có patch: file nhị phân hoặc quá lớn)'))
    .join('\n\n');
  const prompt = [
    'Repo: ' + job.repo + ' (nhánh chính: ' + branch + ')',
    change.pr ? 'Pull request #' + change.pr.number + ': ' + change.pr.title + '\n' + change.pr.body : 'Không có pull request (push thẳng).',
    'Commit:\n' + change.commits.map((c) => '- ' + c.sha.slice(0, 7) + ' ' + c.author + ': ' + c.message.split('\n')[0]).join('\n'),
    'Thay đổi:\n' + diffText,
  ].join('\n\n');

  const tool = {
    name: 'save_review',
    description: 'Lưu kết quả review và bộ testcase cho thay đổi này.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Tóm tắt thay đổi trong 2-4 câu' },
        risk: { type: 'string', enum: ['Thấp', 'Trung bình', 'Cao'] },
        issues: {
          type: 'array',
          description: 'Vấn đề tìm thấy khi review (lỗi, rủi ro bảo mật, thiếu xử lý lỗi, hiệu năng…). Chỉ nêu vấn đề có căn cứ trong diff.',
          items: {
            type: 'object',
            properties: {
              severity: { type: 'string', enum: ['Nghiêm trọng', 'Cao', 'Trung bình', 'Thấp'] },
              file: { type: 'string' },
              detail: { type: 'string' },
              suggestion: { type: 'string' },
            },
            required: ['severity', 'file', 'detail'],
          },
        },
        testcases: {
          type: 'array',
          description: 'Testcase để kiểm tra thay đổi: luồng chính, trường hợp biên, lỗi, hồi quy chức năng liên quan.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'TC-01, TC-02…' },
              area: { type: 'string', description: 'Chức năng / file liên quan' },
              title: { type: 'string' },
              type: { type: 'string', enum: ['Unit', 'Integration', 'E2E', 'Manual', 'Regression', 'Security'] },
              priority: { type: 'string', enum: ['P1', 'P2', 'P3'] },
              preconditions: { type: 'string' },
              steps: { type: 'string', description: 'Các bước, đánh số 1. 2. 3.' },
              expected: { type: 'string' },
            },
            required: ['id', 'area', 'title', 'type', 'priority', 'steps', 'expected'],
          },
        },
      },
      required: ['summary', 'risk', 'issues', 'testcases'],
    },
  };

  // Model mới không cho ép tool_choice "tool"/"any", nên để "auto" và nhắc lại nếu chưa gọi tool.
  const system =
    'Bạn là kỹ sư review code và QA. Viết bằng tiếng Việt. Review đúng phần thay đổi được đưa, ' +
    'chỉ nêu vấn đề có căn cứ trong diff (ghi rõ file). Viết testcase cụ thể, làm theo được, ' +
    'bao phủ luồng chính, trường hợp biên, xử lý lỗi và hồi quy. Trả kết quả bằng cách gọi tool save_review đúng một lần, không viết gì khác.';
  const messages = [{ role: 'user', content: prompt }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        model: cfg_('CLAUDE_MODEL', 'claude-sonnet-5-5'),
        max_tokens: 16000,
        system: system,
        tools: [tool],
        tool_choice: { type: 'auto' },
        messages: messages,
      }),
    });
    const code = res.getResponseCode();
    const data = JSON.parse(res.getContentText() || '{}');
    if (code !== 200) throw new Error('Claude API ' + code + ': ' + ((data.error && data.error.message) || res.getContentText().slice(0, 300)));
    const use = (data.content || []).find((b) => b.type === 'tool_use' && b.name === 'save_review');
    if (use) return use.input;
    messages.push({ role: 'assistant', content: data.content || [] });
    messages.push({ role: 'user', content: 'Hãy gọi tool save_review với kết quả review và testcase.' });
  }
  throw new Error('Claude không trả kết quả review');
}

// ---------- GitHub ----------

function gh_(path) {
  const token = cfg_('GITHUB_TOKEN', '');
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = UrlFetchApp.fetch('https://api.github.com' + path, { headers: headers, muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code >= 300) throw new Error('GitHub ' + code + ' ' + path + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText());
}

// ---------- Google Sheet ----------

function spreadsheet_() {
  const id = PROPS.getProperty('SHEET_ID');
  if (id) {
    try {
      return SpreadsheetApp.openById(id);
    } catch (err) {
      // Sheet bị xoá: tạo lại
    }
  }
  const ss = SpreadsheetApp.create('Testcase review code');
  const folderId = cfg_('DRIVE_FOLDER_ID', '');
  const folder = folderId ? DriveApp.getFolderById(folderId) : folderByName_('Testcase review code');
  DriveApp.getFileById(ss.getId()).moveTo(folder);
  const sh = ss.getSheets()[0].setName(SUMMARY_SHEET);
  sh.appendRow(['Thời gian', 'Repo', 'Commit', 'PR / commit', 'Người merge', 'Rủi ro', 'Số vấn đề', 'Số testcase', 'Tóm tắt', 'Tab chi tiết', 'Link GitHub', 'Lỗi']);
  sh.getRange(1, 1, 1, 12).setFontWeight('bold').setBackground('#d9ead3');
  sh.setFrozenRows(1);
  PROPS.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function folderByName_(name) {
  const it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}

function writeReview_(job, change, review) {
  const ss = spreadsheet_();
  const base = (job.repo.split('/')[1] + '-' + job.after.slice(0, 7)).slice(0, 90);
  let name = base;
  for (let i = 2; ss.getSheetByName(name); i++) name = base + '-' + i;
  const sh = ss.insertSheet(name, 1);
  const head = change.pr ? 'PR #' + change.pr.number + ': ' + change.pr.title : change.commits[change.commits.length - 1].message.split('\n')[0];
  const rows = [
    ['Repo', job.repo],
    ['Thay đổi', head],
    ['Link', change.pr ? change.pr.url : change.url],
    ['Rủi ro', review.risk],
    ['Tóm tắt', review.summary],
    ['Số file', change.files.length + ' file: ' + change.files.map((f) => f.filename).slice(0, 30).join(', ')],
  ];
  sh.getRange(1, 1, rows.length, 2).setValues(rows);
  sh.getRange(1, 1, rows.length, 1).setFontWeight('bold');
  let r = rows.length + 2;

  sh.getRange(r, 1).setValue('Vấn đề khi review').setFontWeight('bold');
  r++;
  const issueHead = ['Mức độ', 'File', 'Chi tiết', 'Gợi ý sửa'];
  const issues = (review.issues || []).map((x) => [x.severity, x.file, x.detail, x.suggestion || '']);
  sh.getRange(r, 1, 1, 4).setValues([issueHead]).setFontWeight('bold').setBackground('#fce5cd');
  if (issues.length) sh.getRange(r + 1, 1, issues.length, 4).setValues(issues);
  else sh.getRange(r + 1, 1).setValue('Không thấy vấn đề đáng kể.');
  r += Math.max(issues.length, 1) + 2;

  sh.getRange(r, 1).setValue('Testcase').setFontWeight('bold');
  r++;
  const tcHead = ['ID', 'Chức năng', 'Tiêu đề', 'Loại', 'Ưu tiên', 'Điều kiện', 'Các bước', 'Kết quả mong đợi', 'Kết quả thực tế', 'Trạng thái'];
  const tcs = (review.testcases || []).map((t) => [t.id, t.area, t.title, t.type, t.priority, t.preconditions || '', t.steps, t.expected, '', 'Chưa test']);
  sh.getRange(r, 1, 1, tcHead.length).setValues([tcHead]).setFontWeight('bold').setBackground('#cfe2f3');
  if (tcs.length) {
    sh.getRange(r + 1, 1, tcs.length, tcHead.length).setValues(tcs);
    const statusRule = SpreadsheetApp.newDataValidation().requireValueInList(['Chưa test', 'Pass', 'Fail', 'Blocked', 'Bỏ qua'], true).build();
    sh.getRange(r + 1, 10, tcs.length, 1).setDataValidation(statusRule);
  }
  sh.setColumnWidths(1, 2, 140);
  sh.setColumnWidth(3, 260);
  sh.setColumnWidths(6, 3, 300);
  sh.getRange(1, 1, r + tcs.length + 1, tcHead.length).setWrap(true).setVerticalAlignment('top');
  return { name: name, url: ss.getUrl() + '#gid=' + sh.getSheetId() };
}

function logRow_(job, info) {
  const ss = spreadsheet_();
  const sh = ss.getSheetByName(SUMMARY_SHEET) || ss.insertSheet(SUMMARY_SHEET, 0);
  const ch = info.change;
  const rv = info.review;
  const title = ch ? (ch.pr ? 'PR #' + ch.pr.number + ': ' + ch.pr.title : ch.commits[ch.commits.length - 1].message.split('\n')[0]) : '';
  const author = ch ? ch.commits[ch.commits.length - 1].author : '';
  sh.insertRowAfter(1);
  sh.getRange(2, 1, 1, 12).setValues([[
    new Date(), job.repo, job.after.slice(0, 7), title, author,
    rv ? rv.risk : '', rv ? (rv.issues || []).length : '', rv ? (rv.testcases || []).length : '',
    rv ? rv.summary : '', info.tab ? info.tab.name : '', ch ? (ch.pr ? ch.pr.url : ch.url) : 'https://github.com/' + job.repo + '/commit/' + job.after,
    info.error || '',
  ]]);
  if (info.tab) {
    sh.getRange(2, 10).setRichTextValue(SpreadsheetApp.newRichTextValue().setText(info.tab.name).setLinkUrl(info.tab.url).build());
  }
}

// ---------- Cài đặt & thử ----------

/** Chạy một lần trong trình soạn thảo: cấp quyền, tạo Sheet, đặt lịch dọn hàng đợi mỗi 15 phút. */
function setup() {
  spreadsheet_();
  const has = ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'processQueue' && t.getUniqueId() !== PROPS.getProperty('SOON_TRIGGER'));
  if (!has) ScriptApp.newTrigger('processQueue').timeBased().everyMinutes(15).create();
  console.log('Sheet: ' + spreadsheet_().getUrl());
  console.log('ANTHROPIC_API_KEY: ' + (cfg_('ANTHROPIC_API_KEY', '') ? 'đã đặt' : 'CHƯA ĐẶT'));
  console.log('GITHUB_TOKEN: ' + (cfg_('GITHUB_TOKEN', '') ? 'đã đặt' : 'CHƯA ĐẶT'));
}

/** Thử review commit mới nhất trên nhánh chính của một repo (đổi tên repo nếu cần). */
function testLatest() {
  const repo = 'bamboosg/webapp';
  const info = gh_('/repos/' + repo);
  const head = gh_('/repos/' + repo + '/commits/' + info.default_branch);
  PROPS.deleteProperty(doneKey_(repo, head.sha));
  reviewJob_({ repo: repo, before: '', after: head.sha, ref: 'refs/heads/' + info.default_branch });
  console.log('Xong: ' + spreadsheet_().getUrl());
}
