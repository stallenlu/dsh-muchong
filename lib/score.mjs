/**
 * M3c — rate the reply that delivered the paper.
 *
 * The literature board closes a request by rating its 应助 floor: the floor
 * carries showkarma(fid,tid,pid,postkey), and the form at
 * misc.php?action=karma carries formhash / score / help_grade. The submit is an
 * AJAX frame. Money changes hands here, so the guards are strict: only my own
 * thread, one of the three star levels the page offers, a coin amount in 1..5,
 * and one ledger row per floor — a second call can never charge twice.
 */
import { BASE, formPost, loggedInFetch, MuchongError } from './session.mjs';
import { parseKarmaEntries, parseKarmaForm, parseReplyList, parseAjaxReply } from './adapter.mjs';
import { requireDiagnosed } from './diagnose.mjs';
import { readState, mutateState } from './store.mjs';

const ALLOWED_GRADES = ['1', '3', '5'];
const REJECTION = /不能|错误|失败|不足|请先|禁止|无效|不允许|超过/i;

function fail(status, message) {
  return { ok: false, status, tid: null, pid: null, grade: null, message };
}

function describe(err) {
  return err && typeof err.message === 'string' ? err.message : '未知错误';
}

function threadUrl(tid) {
  return BASE + '/t-' + encodeURIComponent(String(tid)) + '-1';
}

function karmaFormUrl(entry, score) {
  return BASE + '/bbs/misc.php?action=karma&fid=' + encodeURIComponent(entry.fid)
    + '&tid=' + encodeURIComponent(entry.tid)
    + '&pid=' + encodeURIComponent(entry.pid)
    + '&score=' + encodeURIComponent(String(score))
    + '&page=1';
}

export async function scoreHelp(dir, input, opts = {}) {
  // ① diagnosis gate — no request at all before a contract exists.
  let contract;
  try {
    contract = await requireDiagnosed(dir);
  } catch (err) {
    if (err instanceof MuchongError) return fail(err.status, err.message);
    throw err;
  }

  const tid = String(input?.tid || '').trim();
  const pid = String(input?.pid || '').trim();
  if (!/^\d+$/.test(tid) || !/^\d+$/.test(pid)) {
    return fail('failed', '请传入求助帖主题号与应助楼层号（纯数字）。');
  }
  const grade = String(input?.grade ?? '5');
  const score = String(input?.score ?? '5');
  if (!ALLOWED_GRADES.includes(grade)) {
    return fail('invalid_grade', '满意度只能是 ★有帮助(1)、★★★很有帮助(3) 或 ★★★★★最佳答案(5)。');
  }
  if (!/^[1-5]$/.test(score)) {
    return fail('invalid_score', '奖励金币必须是 1 到 5 的整数。');
  }
  const reason = String(input?.reason ?? '').slice(0, 200);

  // ② one rating per floor. The ledger is checked before any request.
  const state = await readState(dir);
  const scored = Array.isArray(state.scored) ? state.scored : [];
  if (scored.some((x) => x && x.tid === tid && x.pid === pid)) {
    return { ok: true, status: 'already_scored', tid, pid, grade, message: '这一楼已经评分过了，不会重复评分或重复扣金币。' };
  }

  // ③ owner check — never rate on someone else's thread.
  let page;
  try {
    page = await loggedInFetch(dir, threadUrl(tid), { base: opts.base });
  } catch (err) {
    if (err instanceof MuchongError) return fail(err.status, err.message);
    return fail('failed', '读取主题页失败：' + describe(err));
  }
  const owner = String(contract?.self?.username ?? '').trim();
  if (!owner) return fail('site_changed', '账号诊断里没有用户名，无法确认这是不是本人帖子：请重新运行结构诊断。');
  const replies = parseReplyList(page.html).replies;
  const first = replies[0];
  if (!first || String(first.author || '').trim() !== owner) {
    return fail('wrong_thread', '这个主题不是本人发布的求助帖，不会给任何楼层评分。');
  }

  // ④ the floor must actually offer a rating button.
  const entry = parseKarmaEntries(page.html).find((e) => e.pid === pid && e.tid === tid);
  if (!entry) {
    return fail('no_karma_entry', '第 ' + pid + ' 楼没有评分入口（可能不是应助楼层，或已过评分期），不会盲目提交。');
  }

  // ⑤ read the real form, keep its hidden fields and star levels.
  let formPage;
  try {
    formPage = await loggedInFetch(dir, karmaFormUrl(entry, score), { base: opts.base });
  } catch (err) {
    if (err instanceof MuchongError) return fail(err.status, err.message);
    return fail('failed', '读取评分表单失败：' + describe(err));
  }
  const form = parseKarmaForm(formPage.html);
  if (!form.found || form.missing.length || !form.helpGrades.includes(grade)) {
    return fail('site_changed', '评分表单结构变了（缺少防伪字段或没有这一档满意度），已停止，避免误扣金币。');
  }

  const fields = form.fields.map((f) => [f.name, f.value]);
  fields.push(['score', score], ['help_grade', grade], ['kamareason', reason]);

  let result;
  try {
    result = await formPost(dir, new URL(form.action, BASE + '/bbs/').toString(), {
      base: opts.base,
      referer: threadUrl(tid),
      fields,
    });
  } catch (err) {
    if (err instanceof MuchongError) return fail(err.status, err.message);
    return fail('failed', '评分请求失败：' + describe(err));
  }

  const message = result.ajaxMessage || (parseAjaxReply(result.html) || {}).message || null;
  if (message && REJECTION.test(message)) {
    return fail('failed', '站点没有接受这次评分：' + message + '。没有记入台账，修正后可以重试。');
  }

  await mutateState(dir, (current) => {
    const rows = Array.isArray(current.scored) ? current.scored : [];
    return { scored: [...rows, { tid, pid, grade, score, reason, at: Date.now() }] };
  });
  return {
    ok: true,
    status: 'scored',
    tid,
    pid,
    grade,
    message: '已给主题 ' + tid + ' 的第 ' + pid + ' 楼评分（' + (grade === '5' ? '★★★★★最佳答案' : grade === '3' ? '★★★很有帮助' : '★有帮助') + '，' + score + ' 金币）' + (message ? '：' + message : '。'),
  };
}
