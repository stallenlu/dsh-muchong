/* dsh-muchong · 面板客户端 —— 账号 / 能力 / 诊断 三栏
 *
 * 这个文件跑在浏览器里，只跟宿主同源桥（/api/dsh-muchong/*）说话：
 * Cookie 从不经过这里，它只显示 8 位指纹。
 *
 * 两条约束（踩过坑，别再改回去）：
 *   1. factory 只拿到 require。样式只能自己建 <style> 塞进 document.head。
 *   2. 宿主把深色覆盖声明在 body[data-ds-dark-theme] 上，不是 :root。
 *      变量映射必须挂在 body 与 .dsm-root 上，挂 :root 的话暗色会静默用亮色兜底。
 */
window.__ModuleLoader__.load({
  id: "dsh-muchong",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useCallback = React.useCallback;

    const PANEL_ID = "muchong";

    /* 桥接端点：面板只被允许说这几句话 */
    const API = {
      status: "/api/dsh-muchong/status",
      cookie: "/api/dsh-muchong/cookie",
      baidu: "/api/dsh-muchong/baidu",
      diagnose: "/api/dsh-muchong/diagnose",
      settings: "/api/dsh-muchong/settings",
      checkin: "/api/dsh-muchong/checkin",
      ping: "/api/dsh-muchong/ping",
    };

    const POLL_CHOICES = [0, 5, 10, 15, 30, 60];

    /* ───────────────────────── 文案 ───────────────────────── */

    const ZH = {
      title: "小木虫互助",
      subtitle: "领取本人每日积分 · 发一条文献求助 · 应助到了自动下载并结帖",
      accountTitle: "账号",
      accountHint: "Cookie 只加密保存在本机，面板只能看到 8 位指纹，永远不会显示原文。",
      cookieHow: "怎么获取小木虫 Cookie：① Chrome/Edge 登录 muchong.com；② 按 F12 打开开发者工具 → Network（网络）；③ 刷新页面，点任意一条 muchong.com 请求；④ 在 Headers（标头）里找到 Request Headers → Cookie，复制整行值，粘到下面。",
      baiduTitle: "百度网盘登录",
      baiduHint: "网盘应助要自动下载，需要百度登录凭据。三项都加密保存在本机，面板只显示指纹。",
      baiduHow: "怎么获取百度凭据：① 浏览器登录 pan.baidu.com；② 按 F12 → Application（应用）→ Cookies → https://pan.baidu.com；③ 分别复制 BDUSS、STOKEN、BAIDUID 三项的值（只要值，不要 BDUSS= 前缀、不带引号），粘到下面三个框。",
      badgeBaiduIn: "已配置百度凭据",
      badgeBaiduOut: "未配置百度凭据",
      bdussPlaceholder: "BDUSS 的值",
      stokenPlaceholder: "STOKEN 的值",
      baiduIdPlaceholder: "BAIDUID 的值（可留空）",
      saveBaidu: "保存凭据",
      clearBaidu: "清除凭据",
      baiduNeed: "BDUSS 和 STOKEN 都要填：从百度网盘 Cookie 里复制。",
      alreadyBaidu: "本机已保存过百度凭据；输入框留空表示沿用现有配置。要更新请填入新的 BDUSS / STOKEN 再点保存凭据。",
      cookiePlaceholder: "粘贴浏览器里小木虫的整段 Cookie",
      save: "保存",
      clear: "清除",
      refresh: "刷新状态",
      badgeIn: "已导入 Cookie",
      badgeOut: "未导入 Cookie",
      fingerprint: "指纹 ",
      capTitle: "能力",
      checkinLabel: "每天自动领取积分",
      checkinHint: "打开后，插件在后台按下面的频率顺手领取；同一天不会重复领。",
      checkinNow: "立即领取积分",
      pollLabel: "检查应助的频率",
      pollHint: "只检查你自己发的那条求助帖，频率是固定档位，不能随便填。",
      everyMinutes: "每 {n} 分钟检查一次",
      off: "关闭（只在手动运行时检查）",
      diagTitle: "诊断",
      diagHint: "先导入 Cookie，再跑一次诊断。诊断没通过之前，发帖、下载、结帖都不会真的发请求。",
      diagRun: "运行结构诊断",
      diagCopy: "复制诊断结论",
      diagCopyOk: "诊断结论已复制，可以直接贴给别人看。",
      diagNever: "还没有跑过诊断。",
      diagOk: "可以正常使用",
      diagBad: "有环节没通过",
      loading: "读取中…",
      unofficial: "非官方插件，与站点运营方无关",
      footer: "只作用于本人账号与本人求助帖；不刷应助、不回帖、不转金币。",
      needCookie: "请先导入 Cookie。",
      alreadyCookie: "本机已保存过 Cookie；输入框留空表示沿用现有配置。要更新请粘贴新值再点保存。",
      unsaved: "已粘贴但还没保存：点一下「保存」才会生效。",
      saved: "已保存。",
      cleared: "已清除本机保存的 Cookie。",
      checkinDone: "已处理。",
    };

    const EN = {
      title: "Muchong Helper",
      subtitle: "Claim your daily credit, post one literature request, then download and close it automatically",
      accountTitle: "Account",
      accountHint: "The cookie is encrypted on this machine. The panel only ever sees an 8-character fingerprint.",
      cookieHow: "How to get the Muchong cookie: 1) Sign in to muchong.com in Chrome/Edge. 2) Press F12 for DevTools → Network. 3) Refresh and click any muchong.com request. 4) In Headers → Request Headers, find Cookie and copy its whole value below.",
      baiduTitle: "Baidu Netdisk login",
      baiduHint: "Auto-downloading netdisk answers needs Baidu credentials. All three values are encrypted locally; only a fingerprint is shown.",
      baiduHow: "How to get Baidu credentials: 1) Sign in to pan.baidu.com. 2) Press F12 → Application → Cookies → https://pan.baidu.com. 3) Copy the values of BDUSS, STOKEN and BAIDUID (value only, no 'BDUSS=' prefix, no quotes) into the three boxes.",
      badgeBaiduIn: "Baidu credentials set",
      badgeBaiduOut: "No Baidu credentials",
      bdussPlaceholder: "BDUSS value",
      stokenPlaceholder: "STOKEN value",
      baiduIdPlaceholder: "BAIDUID value (optional)",
      saveBaidu: "Save credentials",
      clearBaidu: "Clear credentials",
      baiduNeed: "Both BDUSS and STOKEN are required: copy them from the Baidu Netdisk cookie.",
      alreadyBaidu: "Baidu credentials are already saved on this machine; empty boxes keep the current ones. Fill new BDUSS / STOKEN to update.",
      cookiePlaceholder: "Paste the full muchong cookie from your browser",
      save: "Save",
      clear: "Clear",
      refresh: "Refresh status",
      badgeIn: "Cookie imported",
      badgeOut: "No cookie",
      fingerprint: "Fingerprint ",
      capTitle: "Capabilities",
      checkinLabel: "Claim the daily credit automatically",
      checkinHint: "While on, the plugin claims it in the background at the rate below, never twice a day.",
      checkinNow: "Claim credit now",
      pollLabel: "How often to check for answers",
      pollHint: "Only your own request thread is checked, at a fixed set of intervals.",
      everyMinutes: "Check every {n} minutes",
      off: "Off (manual runs only)",
      diagTitle: "Diagnostics",
      diagHint: "Import the cookie, then run diagnostics. Until it passes, posting, downloading and closing make no network writes.",
      diagRun: "Run diagnostics",
      diagCopy: "Copy diagnostic summary",
      diagCopyOk: "Diagnostic summary copied.",
      diagNever: "Diagnostics have not run yet.",
      diagOk: "Usable",
      diagBad: "Something did not pass",
      loading: "Loading…",
      unofficial: "Unofficial plugin, not affiliated with the site operator",
      footer: "Only your own account and your own request thread: no answer farming, no replies, no credit transfer.",
      needCookie: "Import the cookie first.",
      alreadyCookie: "A cookie is already saved on this machine; leaving the box empty keeps the current one. Paste a new value to update.",
      unsaved: "Pasted but not saved yet: press Save.",
      saved: "Saved.",
      cleared: "The saved cookie has been removed.",
      checkinDone: "Done.",
    };

    // The UI dictionary lives here, inline: the panel renders before any fetch, so
// it cannot load locale/*.json at runtime. Those files are host-side metadata
// (the plugin list uses title/subtitle), and test-client asserts their keys are
// a subset of the dictionary below — so they can never drift into a second,
// silently stale source of UI text.
function pickDict(locale) {
      let tag = "";
      try {
        if (typeof locale === "string") tag = locale;
        else if (locale && typeof locale.current === "string") tag = locale.current;
        else if (locale && typeof locale.get === "function") tag = String(locale.get() || "");
      } catch (e) {
        tag = "";
      }
      if (!tag) return ZH;
      return tag.toLowerCase().indexOf("zh") === 0 ? ZH : EN;
    }

    function fill(text, n) {
      return String(text).replace("{n}", String(n));
    }

    /* ───────────────────────── 样式 ───────────────────────── */

    const CSS = `
/* 颜色只用宿主真实存在的 --dsw-alias-* 语义 token：名字写错时 var() 不报错，
   只会静默回退到字面量，暗色主题下就变成「浅色卡片浮在深色页面上」。
   兜底值按暗色写，浅色主题由宿主 token 自己切换，不需要第二套覆盖。 */
.dsm-root {
  --dsm-text: var(--dsw-alias-label-primary, #f9fafb);
  --dsm-muted: var(--dsw-alias-label-secondary, #cfd3d6);
  --dsm-dim: var(--dsw-alias-label-tertiary, #adb2b8);
  --dsm-card: var(--dsw-alias-card-fill, #1c2027);
  --dsm-line: var(--dsw-alias-border-l2, #ffffff1f);
  --dsm-line-2: var(--dsw-alias-border-l3, #ffffff2e);
  --dsm-fill: var(--dsw-alias-button-primary-fill, #3b82f6);
  --dsm-fg: var(--dsw-alias-label-primary-foreground, #0f1115);
  --dsm-hover: var(--dsw-alias-interactive-bg-hover, #ffffff14);
  --dsm-ok: var(--dsw-alias-state-success-primary, #22c55e);
  --dsm-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --dsm-bad: var(--dsw-alias-state-error-primary, #f43f5e);

  display: flex;
  flex-direction: column;
  gap: 16px;
  height: 100%;
  box-sizing: border-box;
  padding: 20px;
  overflow: auto;
  color: var(--dsm-text);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
body[data-ds-dark-theme] .dsm-root { color-scheme: dark; }
body:not([data-ds-dark-theme]) .dsm-root { color-scheme: light; }

.dsm-root *, .dsm-root *::before, .dsm-root *::after { box-sizing: border-box; }
.dsm-root ::-webkit-scrollbar { width: 8px; height: 8px; }
.dsm-root ::-webkit-scrollbar-thumb { background: var(--dsm-line-2); border-radius: 4px; }
.dsm-root ::-webkit-scrollbar-track { background: transparent; }

.dsm-head { display: flex; flex-direction: column; gap: 4px; }
.dsm-title { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: 0.2px; color: var(--dsm-text); }
.dsm-sub { color: var(--dsm-muted); font-size: 13px; }

/* 三栏等高：align-items 默认的 stretch 才让卡片铺满行高，
   写成 start 会各按自身内容收口，看起来大小不一。 */
.dsm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 16px;
  align-items: stretch;
}
.dsm-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-width: 0;
  padding: 18px;
  border: 1px solid var(--dsm-line);
  border-radius: 14px;
  background: var(--dsm-card);
}
.dsm-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsm-card-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsm-text); }
.dsm-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }

.dsm-hint { color: var(--dsm-muted); font-size: 12.5px; margin: 0; }
/* 贴到卡片底部：三张卡内容长短不一，让说明文字对齐，空白才不会显得是排版事故。 */
.dsm-hint-bottom { margin-top: auto; padding-top: 4px; }
.dsm-input {
  width: 100%; padding: 9px 11px;
  border: 1px solid var(--dsm-line); border-radius: 8px;
  background: transparent; color: var(--dsm-text);
  font-size: 13px; font-family: inherit;
}
.dsm-input::placeholder { color: var(--dsm-dim); }
.dsm-input:focus { outline: none; border-color: var(--dsm-fill); box-shadow: 0 0 0 3px var(--dsm-hover); }
.dsm-select {
  padding: 8px 10px; border: 1px solid var(--dsm-line); border-radius: 8px;
  background: transparent; color: var(--dsm-text);
  font-size: 13px; font-family: inherit; cursor: pointer;
}
.dsm-select:focus { outline: none; border-color: var(--dsm-fill); }
/* 下拉展开的 option 列表是原生控件，不继承 select 的颜色：不显式上色，
   深色主题里就是一页白底配浅灰字。 */
.dsm-select option { background: var(--dsm-card); color: var(--dsm-text); }
.dsm-btn {
  padding: 8px 14px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsm-line); background: transparent;
  color: var(--dsm-text); font-size: 13px; font-family: inherit;
  transition: background .12s ease, border-color .12s ease;
}
.dsm-btn:hover:not(:disabled) { background: var(--dsm-hover); border-color: var(--dsm-line-2); }
.dsm-btn:disabled { opacity: .45; cursor: not-allowed; }
.dsm-btn-primary {
  background: var(--dsm-fill); color: var(--dsm-fg);
  border-color: transparent; font-weight: 600;
}
.dsm-btn-primary:hover:not(:disabled) { background: var(--dsm-fill); filter: brightness(1.08); border-color: transparent; }

.dsm-badge {
  display: inline-flex; align-items: center;
  padding: 2px 9px; border-radius: 9999px;
  font-size: 12px; font-weight: 600; line-height: 1.6;
  border: 1px solid transparent;
}
.dsm-badge-ok { color: var(--dsm-ok); border-color: var(--dsm-ok); background: var(--dsm-hover); }
.dsm-badge-warn { color: var(--dsm-warn); border-color: var(--dsm-warn); background: var(--dsm-hover); }
.dsm-badge-bad { color: var(--dsm-bad); border-color: var(--dsm-bad); background: var(--dsm-hover); }

.dsm-switch { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.dsm-switch input { width: 15px; height: 15px; accent-color: var(--dsm-fill); cursor: pointer; }
.dsm-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
.dsm-item { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; line-height: 1.6; }
.dsm-mark { flex: 0 0 auto; font-weight: 700; }
.dsm-mark-ok { color: var(--dsm-ok); }
.dsm-mark-bad { color: var(--dsm-dim); }
.dsm-mark-warn { color: var(--dsm-warn); }
.dsm-notice {
  padding: 10px 13px; border-radius: 10px;
  border: 1px solid var(--dsm-line); background: var(--dsm-card);
  font-size: 13px; line-height: 1.6;
}
.dsm-notice-bad { border-color: var(--dsm-bad); color: var(--dsm-bad); }
.dsm-notice-ok { border-color: var(--dsm-ok); }
.dsm-foot {
  color: var(--dsm-dim); font-size: 12px;
  display: flex; flex-wrap: wrap; gap: 8px;
  padding-top: 4px; border-top: 1px solid var(--dsm-line);
}
.dsm-sep { flex: 1 1 auto; }
`;

    function insertStyles() {
      if (typeof document === "undefined" || !document.head) return () => {};
      const existing = document.getElementById("dsm-style");
      if (existing) return () => {};
      const el = document.createElement("style");
      el.id = "dsm-style";
      el.textContent = CSS;
      document.head.appendChild(el);
      return () => {
        try {
          if (el.parentNode) el.parentNode.removeChild(el);
        } catch (e) {
          /* already gone */
        }
      };
    }

    /* ───────────────────────── 桥接调用 ───────────────────────── */

    function bridgeUrl(path) {
      try {
        return new URL(path, document.baseURI).toString();
      } catch (e) {
        return path;
      }
    }

    async function call(path, init) {
      const options = Object.assign(
        {
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
        },
        init || {},
      );
      const res = await fetch(bridgeUrl(path), options);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (e) {
        json = null;
      }
      if (!json) throw new Error("面板桥返回了无法解析的内容（HTTP " + res.status + "）");
      if (!res.ok || json.ok === false) {
        throw new Error(json.message || "请求失败（HTTP " + res.status + "）");
      }
      return json;
    }

    /* ───────────────────────── 三栏面板 ───────────────────────── */

    function MuchongPanel(props) {
      const t = (props && props.dict) || ZH;
      const [status, setStatus] = useState(null);
      const [busy, setBusy] = useState("");
      const [notice, setNotice] = useState(null);
      const [cookieText, setCookieText] = useState("");
      const [diag, setDiag] = useState(null);
      const [poll, setPoll] = useState(5);
      const [checkinOn, setCheckinOn] = useState(true);
      const [baiduText, setBaiduText] = useState({ BDUSS: "", STOKEN: "", BAIDUID: "" });

      const loadStatus = useCallback(
        async (live) => {
          setBusy(live ? "status" : "init");
          try {
            const json = await call(API.status + (live ? "?live=1" : ""), { method: "GET" });
            setStatus(json);
            if (typeof json.pollMinutes === "number") setPoll(json.pollMinutes);
            if (typeof json.checkinEnabled === "boolean") setCheckinOn(json.checkinEnabled);
          } catch (err) {
            setNotice({ kind: "bad", text: err.message });
          } finally {
            setBusy("");
          }
        },
        [],
      );

      useEffect(() => {
        loadStatus(false);
      }, []);

      const saveCookie = async () => {
        if (!cookieText.trim()) {
          setNotice(
            hasCookie
              ? { kind: "ok", text: t.alreadyCookie }
              : { kind: "bad", text: t.needCookie },
          );
          return;
        }
        setBusy("cookie");
        try {
          const json = await call(API.cookie, { method: "POST", body: JSON.stringify({ cookie: cookieText.trim() }) });
          setCookieText("");
          setNotice({ kind: "ok", text: json.message || t.saved });
          await loadStatus(false);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const clearCookie = async () => {
        setBusy("cookie");
        try {
          const json = await call(API.cookie, { method: "DELETE" });
          setNotice({ kind: "ok", text: json.message || t.cleared });
          await loadStatus(false);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const saveBaidu = async () => {
        const body = {
          BDUSS: ((baiduText && baiduText.BDUSS) || "").trim(),
          STOKEN: ((baiduText && baiduText.STOKEN) || "").trim(),
          BAIDUID: ((baiduText && baiduText.BAIDUID) || "").trim(),
        };
        if (!body.BDUSS || !body.STOKEN) {
          setNotice(
            s.baiduConfigured
              ? { kind: "ok", text: t.alreadyBaidu }
              : { kind: "bad", text: t.baiduNeed },
          );
          return;
        }
        setBusy("baidu");
        try {
          const json = await call(API.baidu, { method: "POST", body: JSON.stringify(body) });
          setBaiduText({ BDUSS: "", STOKEN: "", BAIDUID: "" });
          setNotice({ kind: "ok", text: json.message || t.saved });
          await loadStatus(false);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const clearBaidu = async () => {
        setBusy("baidu");
        try {
          const json = await call(API.baidu, { method: "DELETE" });
          setNotice({ kind: "ok", text: json.message || t.cleared });
          await loadStatus(false);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const runCheckin = async () => {
        setBusy("checkin");
        try {
          const json = await call(API.checkin, { method: "POST", body: JSON.stringify({}) });
          setNotice({ kind: "ok", text: json.message || t.checkinDone });
          await loadStatus(true);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const saveSettings = async (patch) => {
        try {
          const json = await call(API.settings, { method: "POST", body: JSON.stringify(patch) });
          if (typeof json.pollMinutes === "number") setPoll(json.pollMinutes);
          if (typeof json.checkinEnabled === "boolean") setCheckinOn(json.checkinEnabled);
          setNotice({ kind: "ok", text: json.message || t.saved });
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        }
      };

      const runDiagnose = async () => {
        setBusy("diag");
        try {
          const json = await call(API.diagnose, { method: "POST", body: JSON.stringify({}) });
          setDiag(json);
          setNotice({ kind: json.ok ? "ok" : "bad", text: json.message });
          await loadStatus(false);
        } catch (err) {
          setNotice({ kind: "bad", text: err.message });
        } finally {
          setBusy("");
        }
      };

      const copyDiag = async () => {
        const sections = (diag && diag.sections) || [];
        const lines = sections.map(function (s) {
          const mark = s.found ? "[通过] " : "[未通过] ";
          return mark + s.title + "：" + s.note;
        });
        const text = (diag && diag.message ? diag.message + "\n" : "") + lines.join("\n");
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard) {
            await navigator.clipboard.writeText(text);
            setNotice({ kind: "ok", text: t.diagCopyOk });
            return;
          }
        } catch (e) {
          /* fall through to the notice below */
        }
        setNotice({ kind: "bad", text: "复制失败，请手动选择下面的诊断结论。" });
      };

      const s = status || {};
      const loggedIn = s.loggedIn === true;
      // 没有 Cookie 时这几个按钮只可能换来一条红字：直接置灰，别让用户白点。
      const hasCookie = Boolean(s.fingerprint);
      const badgeClass = loggedIn ? "dsm-badge dsm-badge-ok" : "dsm-badge dsm-badge-warn";
      const sections = (diag && diag.sections) || [];
      const diagOk = diag ? diag.ok === true : false;

      return h(
        "div",
        { className: "dsm-root" },
        h(
          "div",
          { className: "dsm-head" },
          h("h2", { className: "dsm-title" }, t.title),
          h("div", { className: "dsm-sub" }, t.subtitle),
        ),

        notice
          ? h(
              "div",
              { className: notice.kind === "bad" ? "dsm-notice dsm-notice-bad" : "dsm-notice dsm-notice-ok" },
              notice.text,
            )
          : null,

        h(
          "div",
          { className: "dsm-grid" },

          /* ── 账号 ─────────────────────────────────────────────── */
          h(
            "section",
            { className: "dsm-card" },
            h("div", { className: "dsm-card-head" }, h("h3", { className: "dsm-card-title" }, t.accountTitle)),
            h(
              "div",
              { className: "dsm-row" },
              h("span", { className: badgeClass }, loggedIn ? t.badgeIn : t.badgeOut),
              s.fingerprint ? h("span", { className: "dsm-hint" }, t.fingerprint + s.fingerprint) : null,
            ),
            h("p", { className: "dsm-hint" }, s.message || t.accountHint),
            h("p", { className: "dsm-hint dsm-hint-bottom" }, t.cookieHow),
            h("input", {
              className: "dsm-input",
              type: "password",
              value: cookieText,
              placeholder: t.cookiePlaceholder,
              autoComplete: "off",
              spellCheck: false,
              onChange: (e) => setCookieText(e.target.value),
            }),
            h(
              "div",
              { className: "dsm-row" },
              h("button", { className: "dsm-btn dsm-btn-primary", onClick: saveCookie, disabled: busy === "cookie" }, t.save),
              h("button", { className: "dsm-btn", onClick: clearCookie, disabled: busy === "cookie" }, t.clear),
              h("button", { className: "dsm-btn", onClick: () => loadStatus(true), disabled: busy === "status" }, t.refresh),
            ),
            cookieText.trim() && !hasCookie
              ? h("p", { className: "dsm-hint dsm-mark-warn" }, t.unsaved)
              : null,
            h("p", { className: "dsm-hint dsm-hint-bottom" }, t.accountHint),
          ),

          /* ── 百度网盘 ─────────────────────────────────────────── */
          h(
            "section",
            { className: "dsm-card" },
            h("div", { className: "dsm-card-head" }, h("h3", { className: "dsm-card-title" }, t.baiduTitle)),
            h(
              "div",
              { className: "dsm-row" },
              h("span", { className: s.baiduConfigured ? "dsm-badge dsm-badge-ok" : "dsm-badge dsm-badge-warn" }, s.baiduConfigured ? t.badgeBaiduIn : t.badgeBaiduOut),
              s.baiduFingerprint ? h("span", { className: "dsm-hint" }, t.fingerprint + s.baiduFingerprint) : null,
            ),
            h("p", { className: "dsm-hint" }, t.baiduHint),
            h("p", { className: "dsm-hint dsm-hint-bottom" }, t.baiduHow),
            h("input", { className: "dsm-input", type: "password", value: (baiduText && baiduText.BDUSS) || "", placeholder: t.bdussPlaceholder, autoComplete: "off", spellCheck: false, onChange: (e) => setBaiduText(Object.assign({}, baiduText, { BDUSS: e.target.value })) }),
            h("input", { className: "dsm-input", type: "password", value: (baiduText && baiduText.STOKEN) || "", placeholder: t.stokenPlaceholder, autoComplete: "off", spellCheck: false, onChange: (e) => setBaiduText(Object.assign({}, baiduText, { STOKEN: e.target.value })) }),
            h("input", { className: "dsm-input", type: "password", value: (baiduText && baiduText.BAIDUID) || "", placeholder: t.baiduIdPlaceholder, autoComplete: "off", spellCheck: false, onChange: (e) => setBaiduText(Object.assign({}, baiduText, { BAIDUID: e.target.value })) }),
            h(
              "div",
              { className: "dsm-row" },
              h("button", { className: "dsm-btn dsm-btn-primary", onClick: saveBaidu, disabled: busy === "baidu" }, t.saveBaidu),
              h("button", { className: "dsm-btn", onClick: clearBaidu, disabled: busy === "baidu" }, t.clearBaidu),
            ),
          ),

          /* ── 能力 ─────────────────────────────────────────────── */
          h(
            "section",
            { className: "dsm-card" },
            h("div", { className: "dsm-card-head" }, h("h3", { className: "dsm-card-title" }, t.capTitle)),
            h(
              "label",
              { className: "dsm-switch" },
              h("input", {
                type: "checkbox",
                checked: checkinOn,
                onChange: (e) => saveSettings({ checkinEnabled: e.target.checked }),
              }),
              t.checkinLabel,
            ),
            h("p", { className: "dsm-hint" }, t.checkinHint),
            h(
              "div",
              { className: "dsm-row" },
              h(
                "button",
                { className: "dsm-btn dsm-btn-primary", onClick: runCheckin, disabled: busy === "checkin" || !hasCookie },
                t.checkinNow,
              ),
            ),
            h("p", { className: "dsm-hint" }, t.pollLabel),
            h(
              "select",
              {
                className: "dsm-select",
                value: poll,
                onChange: (e) => saveSettings({ pollMinutes: Number(e.target.value) }),
              },
              POLL_CHOICES.map((n) =>
                h("option", { key: String(n), value: n }, n === 0 ? t.off : fill(t.everyMinutes, n)),
              ),
            ),
            h("p", { className: "dsm-hint dsm-hint-bottom" }, t.pollHint),
          ),

          /* ── 诊断 ─────────────────────────────────────────────── */
          h(
            "section",
            { className: "dsm-card" },
            h(
              "div",
              { className: "dsm-card-head" },
              h("h3", { className: "dsm-card-title" }, t.diagTitle),
              diag
                ? h(
                    "span",
                    { className: diagOk ? "dsm-badge dsm-badge-ok" : "dsm-badge dsm-badge-bad" },
                    diagOk ? t.diagOk : t.diagBad,
                  )
                : null,
            ),
            h("p", { className: "dsm-hint" }, t.diagHint),
            h(
              "div",
              { className: "dsm-row" },
              h(
                "button",
                { className: "dsm-btn dsm-btn-primary", onClick: runDiagnose, disabled: busy === "diag" || !hasCookie },
                t.diagRun,
              ),
              h("button", { className: "dsm-btn", onClick: copyDiag, disabled: !diag }, t.diagCopy),
            ),
            sections.length
              ? h(
                  "ul",
                  { className: "dsm-list" },
                  sections.map((sec, i) =>
                    h(
                      "li",
                      { className: "dsm-item", key: String(i) },
                      h(
                        "span",
                        { className: sec.found ? "dsm-mark dsm-mark-ok" : "dsm-mark dsm-mark-bad" },
                        sec.found ? "✓" : "—",
                      ),
                      h("span", null, h("b", null, sec.title + "："), sec.note),
                    ),
                  ),
                )
              : h("p", { className: "dsm-hint dsm-hint-bottom" }, t.diagNever),
          ),
        ),

        h(
          "div",
          { className: "dsm-foot" },
          h("span", null, t.footer),
          h("span", null, t.unofficial),
        ),
      );
    }

    function PanelIcon(props) {
      const px = props && typeof props.size === "number" ? props.size : 16;
      return h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: px,
          height: px,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        },
        h("path", { d: "M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z" }),
        h("path", { d: "M8 7.5h7M8 11h5" }),
        h("path", { d: "M9 17.5l1.8 1.8 3.7-3.7" }),
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        // 这个 bundle 在启动关键路径上：这里抛异常等于整个面板都不出现。
        // 装饰性面板必须能退化成「没有这个标签页」，而不是「没有界面」。
        try {
          const locale = typeof ctx.get === "function" ? ctx.get("locale") : undefined;
          const dict = pickDict(locale);

          ctx.effect(() => {
            const off = insertStyles();
            return () => {
              try {
                off();
              } catch (e) {
                /* already gone */
              }
            };
          }, "dsh-muchong: styles");

          const register = (slot, options, component, label) => {
            try {
              ctx.slots.inject(slot, function* () {
                try {
                  yield ctx.slots.register(options, component);
                } catch (error) {
                  console.error("dsh-muchong: failed to register " + label, error);
                }
              });
            } catch (error) {
              console.error("dsh-muchong: inject " + label, error);
            }
          };

          register(
            "sidebar.panellist",
            { name: "sidebar.panellist", id: PANEL_ID, order: 62, label: () => dict.title },
            (p) => h(PanelIcon, { size: p && p.size }),
            "sidebar entry",
          );

          register("main", { name: "main", key: PANEL_ID }, () => h(MuchongPanel, { dict }), "main page");
        } catch (error) {
          console.error("dsh-muchong: failed to mount", error);
        }
      },
    };
  },
});
