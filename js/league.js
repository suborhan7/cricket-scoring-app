// Accounts, tournaments, teams, fixtures and syncing scored balls to Supabase.
// Builds on the screens in app.js through CSA.ui. Quick matches keep working with no account.
(function () {
  const ui = CSA.ui, E = CSA.engine, S = CSA.store, cfg = CSA.config || {};
  const esc = ui.esc;
  // A password-reset email link lands here as #access_token=…&type=recovery, a sign-up
  // confirmation link as …&type=signup (or #error=… when either has expired). Read it before the Supabase client clears it from the address bar.
  const landing = location.hash;
  const sb = window.supabase && cfg.supabaseUrl ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey) : null;
  if (!sb) return;

  const L = {
    user: null,
    mine: null, mineLoading: false, mineError: "",
    tour: null,      // the open tournament: { id, t, teams, matches, roles, loading, error }
    forms: {},       // form state by screen, kept as people type (see the input listener)
    badge: {},       // sync state per match id
    me: undefined,   // the signed-in user's own player profile: undefined while loading, null if none yet
    myTeams: null,   // teams they created, captain or play for
  };

  const publicUrl = (bucket, path) => (path ? `${cfg.supabaseUrl}/storage/v1/object/public/${bucket}/${path}` : "");
  const errText = (e) => (e && e.message) || "Something went wrong. Check your connection and try again.";
  const onScreen = (...names) => names.includes(ui.view().screen);
  const rerender = (...names) => { if (onScreen(...names)) ui.render(); };
  const displayName = () => (L.user && ((L.user.user_metadata && L.user.user_metadata.full_name) || L.user.email)) || "";

  const SHARE_ICON = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>`;
  // Links like …/#/t/<id> and …/#/m/<id> open a tournament or a match straight away.
  const EDIT_ICON = `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
  const shareUrl = (kind, id) => `${location.origin}${location.pathname}#/${kind}/${id}`;

  function bar(title, back, extra) {
    return `<header class="bar"><button class="icon-btn" data-act="${back || "home"}" ${extra || ""} aria-label="Back">←</button><h1>${title}</h1></header>`;
  }

  function badge(t, size) {
    const style = `--c1:${t.primary_color || "#0F7A45"};--c2:${t.secondary_color || "#0E1A14"}`;
    const initials = esc((t.short_name || ui.shortName(t.name || "?")).slice(0, 4));
    // With no signal the logo can't load, so it falls back to the coloured initials.
    return t.logo_path
      ? `<img class="logo logo-${size || "s"}" src="${esc(publicUrl("logos", t.logo_path))}" alt="" loading="lazy" data-i="${initials}" data-s="${style}"
          onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:this.className+' logo-initials',textContent:this.dataset.i,style:this.dataset.s}))">`
      : `<span class="logo logo-${size || "s"} logo-initials" style="${style}">${initials}</span>`;
  }

  // Opens the phone's share sheet, or copies the link where there is none.
  async function shareLink(title, text, url, copied) {
    try {
      if (navigator.share) return await navigator.share({ title, text, url });
      await navigator.clipboard.writeText(`${text} ${url}`);
      ui.toast(copied || "Link copied");
    } catch (e) { if (!e || e.name !== "AbortError") window.prompt("Copy this link", url); }
  }

  // ---------- Accounts ----------

  function setUser(u) {
    const changed = (u && u.id) !== (L.user && L.user.id);
    L.user = u || null;
    if (!L.user) L.recovering = false;
    if (!changed) return;
    L.mine = null; L.me = undefined; L.myTeams = null;
    if (L.user) { loadMine(); loadMe(); syncPending(); } else ui.render();
  }
  sb.auth.getSession().then(({ data }) => { L.ready = true; setUser(data.session && data.session.user); openLink(); if (CSA.hub) CSA.hub.runPending(); });
  window.addEventListener("hashchange", openLink);
  sb.auth.onAuthStateChange((ev, session) => {
    setUser(session && session.user);
    if (ev === "PASSWORD_RECOVERY") startRecovery();
  });
  if (/type=recovery/.test(landing)) startRecovery();
  else if (/type=(signup|email)\b/.test(landing)) {
    // Opened the confirmation link: the email is real and they are now signed in.
    setTimeout(() => {
      if (/access_token=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
      ui.toast("Email confirmed. Welcome!");
      ui.lastTab = "profile";
      ui.go("profile");
    }, 600);
  }
  else if (/error_code=/.test(landing) && /#error=|&error=/.test(landing)) {
    // An old or already-used email link (reset or confirmation): say so on the sign-in screen.
    history.replaceState(null, "", location.pathname + location.search);
    setTimeout(() => {
      Object.assign(form("account", {}), { mode: "in", error: "That email link has expired or was already used. Sign in to get a new confirmation link, or tap Forgot password." });
      ui.go("account");
    }, 300);
  }

  // Opened from a reset email: they are signed in for now, and must pick a new password.
  function startRecovery() {
    if (L.recovering) return;
    L.recovering = true;
    if (/^#?$|access_token=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
    L.forms.newpass = { open: true };
    setTimeout(() => ui.go("account"), 300);
  }

  async function loadMine() {
    L.mineLoading = true; rerender("home", "tours");
    const { data, error } = await sb.from("tournament_members").select("role, tournaments(*)").eq("user_id", L.user.id);
    L.mineLoading = false;
    if (error) L.mineError = errText(error);
    else {
      const byId = new Map();
      for (const row of data) {
        if (!row.tournaments) continue;
        const t = byId.get(row.tournaments.id) || Object.assign({ roles: [] }, row.tournaments);
        t.roles.push(row.role); byId.set(t.id, t);
      }
      L.mine = [...byId.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
      L.mineError = "";
    }
    rerender("home", "tours");
  }

  // ---------- My player profile and my teams ----------

  const TEAM_COLS = "id, name, short_name, logo_path, primary_color, secondary_color, captain_player_id, created_by, team_players(count)";

  async function loadMe() {
    const uid = L.user && L.user.id;
    if (!uid) return;
    const { data, error } = await sb.from("players").select("*").eq("claimed_by", uid).maybeSingle();
    if (!L.user || L.user.id !== uid) return;
    L.me = error ? L.me || null : data;
    await loadMyTeams();
    if (CSA.hub) CSA.hub.meLoaded();
  }

  // Teams the user created, captains, or plays in. `manage` marks the ones they can run.
  async function loadMyTeams() {
    const uid = L.user && L.user.id, me = L.me;
    if (!uid) return;
    const none = Promise.resolve({ data: [] });
    const [own, cap, squad] = await Promise.all([
      sb.from("teams").select(TEAM_COLS).eq("created_by", uid),
      me ? sb.from("teams").select(TEAM_COLS).eq("captain_player_id", me.id) : none,
      me ? sb.from("team_players").select(`teams(${TEAM_COLS})`).eq("player_id", me.id) : none,
    ]);
    if (!L.user || L.user.id !== uid) return;
    const byId = new Map();
    for (const t of [].concat(own.data || [], cap.data || [], (squad.data || []).map((r) => r.teams).filter(Boolean))) {
      byId.set(t.id, Object.assign(t, {
        count: (t.team_players && t.team_players[0] ? t.team_players[0].count : 0),
        manage: t.created_by === uid || (!!me && t.captain_player_id === me.id),
        captain: !!me && t.captain_player_id === me.id,
      }));
    }
    L.myTeams = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
    rerender("home", "teams", "profile", "tour");
  }

  // ---------- Live and recent matches (everyone, signed in or not) ----------

  L.feed = null;
  let feedSig = "";
  const feedTeams = new Map();
  async function loadFeed() {
    const cols = "id, tournament_id, team1_id, team2_id, status, result_text, winner_team_id, summary, stage, created_at, tournaments(name, short_name)";
    const q = (c) => sb.from("matches").select(c).in("status", ["live", "done", "abandoned"]).order("created_at", { ascending: false }).limit(12);
    // The live score column comes with migration 0014; without it the feed still loads.
    let { data, error } = await q(L.noLive ? cols : cols + ", live");
    if (error && /live/.test(error.message || "")) { L.noLive = true; ({ data, error } = await q(cols)); }
    if (error) return;
    // Nothing changed since the last check: no team lookup and no redraw.
    const sig = JSON.stringify(data);
    if (L.feed && sig === feedSig) return;
    feedSig = sig;
    // Teams are looked up once and then kept; only teams new to the feed are asked for.
    const ids = [...new Set([].concat(...data.map((m) => [m.team1_id, m.team2_id])))].filter((id) => !feedTeams.has(id));
    if (ids.length) {
      const { data: teams, error: tErr } = await sb.from("teams").select("id, name, short_name, logo_path, primary_color, secondary_color").in("id", ids);
      if (tErr) feedSig = ""; // ask again on the next check
      for (const t of teams || []) feedTeams.set(t.id, t);
    }
    L.feed = data.map((m) => Object.assign(m, { a: feedTeams.get(m.team1_id) || { short_name: "?" }, b: feedTeams.get(m.team2_id) || { short_name: "?" } }))
      .sort((x, y) => (y.status === "live") - (x.status === "live") || String(y.created_at).localeCompare(String(x.created_at)));
    rerender("home");
  }
  loadFeed();
  setInterval(() => { if (onScreen("home") && document.visibilityState === "visible") loadFeed(); }, 20 * 1000);

  function feedHtml() {
    if (!L.feed || !L.feed.length) return "";
    // A live match shows its live score (runs-wickets and overs); a finished one its summary.
    const score = (m, i) => {
      const lv = m.live && m.live.inn && m.live.inn.find((x) => x.team === i);
      if (lv && (m.status === "live" || !m.summary)) return `${lv.r}/${lv.w}${m.status === "live" ? ` <small>(${E.oversText(lv.b, m.live.bpo || 6)})</small>` : ""}`;
      const inn = m.summary && m.summary.innings && m.summary.innings.find((x) => x.team === i);
      return inn ? `${inn.runs}/${inn.wickets}` : "";
    };
    const rows = L.feed.slice(0, 8).map((m) => `<li><button class="feed-row" data-act="feed-open" data-id="${m.id}" data-t="${m.tournament_id}">
        <span class="feed-top"><small>${esc((m.tournaments && (m.tournaments.short_name || m.tournaments.name)) || "")}</small>${m.status === "live" ? `<span class="pill pill-live">LIVE</span>` : ""}</span>
        <span class="feed-team ${m.winner_team_id && m.winner_team_id === m.team1_id ? "won" : ""}">${badge(m.a)}<b>${esc(m.a.short_name)}</b><span>${score(m, 0)}</span></span>
        <span class="feed-team ${m.winner_team_id && m.winner_team_id === m.team2_id ? "won" : ""}">${badge(m.b)}<b>${esc(m.b.short_name)}</b><span>${score(m, 1)}</span></span>
        <small class="feed-result">${esc(m.status === "live" ? (m.live && m.live.line) || "In progress" : m.result_text || "")}</small></button></li>`).join("");
    return `<div class="stack-s"><h2 class="eyebrow">Live and recent</h2><ul class="feed">${rows}</ul></div>`;
  }

  ui.screens.account = () => {
    if (L.user && L.recovering) {
      return bar("Set a new password") + `<section class="wrap stack">
        <p>Choose a new password for <b>${esc(L.user.email)}</b>. You'll use it to sign in from now on, on every phone.</p>
        ${newPassForm()}</section>`;
    }
    if (L.user) {
      const np = form("newpass", {});
      return bar("Account") + `<section class="wrap stack">
        <p>Signed in as <b>${esc(L.user.email)}</b>.</p>
        ${np.open ? newPassForm() : `<button class="btn" data-act="newpass-open">Change password</button>`}
        <button class="btn" data-act="sign-out">Sign out</button>
        <a class="link-btn" href="privacy.html" target="_blank" rel="noopener">Privacy policy</a>
        ${deleteBox()}</section>`;
    }
    const f = form("account", { mode: "in" }), up = f.mode === "up";
    if (f.mode === "forgot") {
      return bar("Forgot password", "auth-back") + `<section class="wrap stack">
      <form class="card stack-s" data-form="forgot">
        <p class="muted">Enter the email you signed up with. We'll send a link to set a new password.</p>
        ${field("Email", `<input id="forgot-email" data-f="account.email" type="email" value="${esc(f.email || "")}" autocomplete="email" required>`)}
        ${f.note ? `<p class="note">${esc(f.note)}</p>` : ""}${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}
        <button class="btn btn-primary btn-big" type="submit" ${f.busy ? "disabled" : ""}>${f.busy ? "Sending…" : "Send reset link"}</button>
      </form>
      <button class="link-btn" data-act="auth-mode" data-m="in">Back to sign in</button></section>`;
    }
    if (f.mode === "check") {
      return bar("Confirm your email", "auth-back") + `<section class="wrap stack">
      <div class="card stack-s">
        <b>Check your inbox</b>
        <p>We sent a confirmation link to <b>${esc(f.sentTo || f.email || "")}</b>. Open it to finish creating your account. Then you can sign in.</p>
        <p class="muted small">Not there? Look in Spam or Promotions. The link only works for a real email you can open.</p>
        ${f.note ? `<p class="note">${esc(f.note)}</p>` : ""}${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}
        <button class="btn" data-act="auth-resend" ${f.busy ? "disabled" : ""}>${f.busy ? "Sending…" : "Send the link again"}</button>
      </div>
      <div class="row-between"><button class="link-btn" data-act="auth-mode" data-m="in">Back to sign in</button>
      <button class="link-btn" data-act="auth-mode" data-m="up">Wrong email?</button></div></section>`;
    }
    return bar(up ? "Create account" : "Sign in") + `<section class="wrap stack">
      <div class="chips"><button class="chip ${up ? "" : "on"}" data-act="auth-mode" data-m="in">Sign in</button><button class="chip ${up ? "on" : ""}" data-act="auth-mode" data-m="up">Create account</button></div>
      ${googleOk() ? `<button class="btn btn-big btn-google" data-act="auth-google"><svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>Continue with Google</button>
      <p class="or"><span>or with email</span></p>` : ""}
      <form class="card stack-s" data-form="auth">
        ${up ? field("Your name", `<input id="auth-name" data-f="account.name" value="${esc(f.name || "")}" autocomplete="name">`) : ""}
        ${field("Email", `<input id="auth-email" data-f="account.email" type="email" value="${esc(f.email || "")}" autocomplete="email" required>`)}
        ${field("Password", `<input id="auth-pass" data-f="account.pass" type="password" minlength="6" autocomplete="${up ? "new-password" : "current-password"}" required>`)}
        ${f.note ? `<p class="note">${esc(f.note)}</p>` : ""}${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}
        ${f.suggest ? `<button class="btn btn-small" type="button" data-act="auth-suggest">Use ${esc(f.suggest)}</button>` : ""}
        ${f.unconfirmed ? `<button class="btn btn-small" type="button" data-act="auth-resend">Send the confirmation link again</button>` : ""}
        <button class="btn btn-primary btn-big" type="submit" ${f.busy ? "disabled" : ""}>${f.busy ? "Please wait…" : up ? "Create account" : "Sign in"}</button>
      </form>
      ${up ? "" : `<button class="link-btn" data-act="auth-mode" data-m="forgot">Forgot password?</button>`}</section>`;
  };

  function newPassForm() {
    const f = form("newpass", {});
    return `<form class="card stack-s" data-form="newpass">
      ${field("New password", `<input id="np-pass" type="password" minlength="6" autocomplete="new-password" required>`, "At least 6 characters.")}
      ${field("Type it again", `<input id="np-pass2" type="password" minlength="6" autocomplete="new-password" required>`)}
      ${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}
      <button class="btn btn-primary btn-big" type="submit" ${f.busy ? "disabled" : ""}>${f.busy ? "Saving…" : "Save new password"}</button>
      ${L.recovering ? "" : `<button class="link-btn" type="button" data-act="newpass-cancel">Cancel</button>`}
    </form>`;
  }

  async function submitNewPass() {
    const f = form("newpass", {});
    const a = (document.getElementById("np-pass") || {}).value || "", b = (document.getElementById("np-pass2") || {}).value || "";
    if (a.length < 6) { f.error = "Use at least 6 characters."; return ui.render(); }
    if (a !== b) { f.error = "The two passwords don't match."; return ui.render(); }
    f.busy = true; f.error = ""; ui.render();
    const { error } = await sb.auth.updateUser({ password: a });
    f.busy = false;
    if (error) {
      f.error = /different from the old/i.test(error.message) ? "That's your old password. Pick a new one." : errText(error);
      return ui.render();
    }
    const wasRecovering = L.recovering;
    L.recovering = false; L.forms.newpass = {};
    ui.toast("Password changed");
    if (wasRecovering) ui.go("home"); else ui.render();
  }

  // Where email links (confirmation, reset) come back to. In the APK they open in the phone's browser.
  const emailBack = () => (/^https?:/.test(location.origin) ? location.origin + location.pathname : cfg.siteUrl);

  async function resendConfirm() {
    const f = form("account", {});
    const email = (f.sentTo || f.email || "").trim();
    if (!email) { f.error = "Enter your email first."; return ui.render(); }
    f.busy = true; f.error = ""; f.note = ""; ui.render();
    const { error } = await sb.auth.resend({ type: "signup", email, options: { emailRedirectTo: emailBack() } });
    f.busy = false;
    if (error) f.error = /rate|seconds|too many/i.test(error.message) ? "Wait a minute before asking for another link." : errText(error);
    else { f.unconfirmed = false; f.note = "Sent again. Check your inbox and spam folder."; }
    ui.render();
  }

  async function submitForgot() {
    const f = form("account", {});
    f.email = ((document.getElementById("forgot-email") || {}).value || f.email || "").trim();
    if (!f.email) { f.error = "Enter your email."; return ui.render(); }
    f.busy = true; f.error = ""; f.note = ""; ui.render();
    // The link comes back to this web address (in the APK it opens in the phone's browser).
    const back = emailBack();
    const { error } = await sb.auth.resetPasswordForEmail(f.email, back ? { redirectTo: back } : {});
    f.busy = false;
    if (error) {
      f.error = /rate|seconds|too many/i.test(error.message) ? "Too many tries. Wait a minute, then ask again." : errText(error);
      return ui.render();
    }
    f.note = "If an account uses this email, a reset link is on its way. Check your inbox and spam folder. The link works once.";
    ui.render();
  }

  function deleteBox() {
    const f = form("delacct", {});
    if (!f.open) return `<button class="link-btn danger-link" data-act="acct-del-open">Delete my account</button>`;
    return `<div class="card stack-s danger-card">
      <b>Delete your account?</b>
      <p class="muted">This removes your login, your roles and your alerts. Tournaments where you are the only organiser are deleted with all their matches. Tournaments shared with other organisers stay. This can't be undone.</p>
      ${field("Type DELETE to confirm", `<input id="del-confirm" data-f="delacct.text" value="${esc(f.text || "")}" autocomplete="off" autocapitalize="characters">`)}
      ${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}
      <div class="row-between"><button class="btn" data-act="acct-del-cancel">Cancel</button>
      <button class="btn btn-danger" data-act="acct-del" ${f.busy ? "disabled" : ""}>${f.busy ? "Deleting…" : "Delete account"}</button></div></div>`;
  }

  // Google sign-in runs in the browser only: Google blocks it inside app web views.
  const googleOk = () => cfg.googleLogin && !(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

  async function submitAuth() {
    const f = form("account"), up = f.mode === "up";
    f.email = (document.getElementById("auth-email") || {}).value || f.email;
    f.pass = (document.getElementById("auth-pass") || {}).value || f.pass;
    f.suggest = ""; f.unconfirmed = false;
    if (!f.email || !f.pass) { f.error = "Enter your email and a password."; return ui.render(); }
    f.email = f.email.trim();
    if (up) {
      const chk = CSA.emailCheck ? CSA.emailCheck.check(f.email) : { ok: true };
      if (!chk.ok) { f.error = chk.error; f.suggest = chk.suggest || ""; return ui.render(); }
      if (f.pass.length < 6) { f.error = "Use at least 6 characters for the password."; return ui.render(); }
    }
    f.busy = true; f.error = ""; f.note = ""; ui.render();
    const res = up
      ? await sb.auth.signUp({ email: f.email, password: f.pass, options: { data: { full_name: (f.name || "").trim() }, emailRedirectTo: emailBack() } })
      : await sb.auth.signInWithPassword({ email: f.email, password: f.pass });
    f.busy = false; f.pass = "";
    if (res.error) {
      if (/not confirmed/i.test(res.error.message)) { f.error = "Confirm your email first. Open the link we sent you, then sign in."; f.unconfirmed = true; }
      else if (/already registered|already exists/i.test(res.error.message)) f.error = "An account already uses this email. Sign in, or tap Forgot password.";
      else if (/rate|seconds|too many/i.test(res.error.message)) f.error = "Too many tries. Wait a minute, then try again.";
      else f.error = res.error.message;
      return ui.render();
    }
    // With email confirmation on, Supabase answers a sign-up for an email that already has an
    // account with a user that has no identities (and sends nothing).
    if (up && res.data.user && Array.isArray(res.data.user.identities) && !res.data.user.identities.length) {
      f.mode = "in"; f.error = "An account already uses this email. Sign in, or tap Forgot password."; return ui.render();
    }
    if (!res.data.session) { f.sentTo = f.email; f.mode = "check"; return ui.render(); }
    L.forms.account = null;
    ui.toast(up ? "Welcome! Set up your player profile." : "Signed in");
    // A new account goes straight to setting up the player profile.
    ui.lastTab = up ? "profile" : "home";
    ui.go(ui.lastTab);
  }

  // ---------- Small form helpers ----------

  function form(key, defaults) { return L.forms[key] || (L.forms[key] = Object.assign({}, defaults || {})); }
  function field(label, control, hint) { return `<label class="field"><span>${label}</span>${control}${hint ? `<small class="muted">${hint}</small>` : ""}</label>`; }
  function status(f) { return `${f.error ? `<p class="error">${esc(f.error)}</p>` : ""}`; }
  function needUser() { if (L.user) return true; ui.go("account"); return false; }

  // Shrinks a picked image to at most `max` pixels on its longest side and returns a PNG.
  async function shrink(file, max) {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    return { blob, canvas: c, url: URL.createObjectURL(blob) };
  }

  // Two card colours from a logo: its most common strong colour, then one far from it on the colour wheel.
  function logoColors(canvas) {
    const { width: w, height: h } = canvas, d = canvas.getContext("2d").getImageData(0, 0, w, h).data;
    const bins = Array.from({ length: 12 }, () => ({ n: 0, r: 0, g: 0, b: 0 }));
    for (let i = 0; i < d.length; i += 16) {
      if (d[i + 3] < 200) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const l = (mx + mn) / 510, s = mx === mn ? 0 : (mx - mn) / (255 - Math.abs(mx + mn - 255));
      if (s < 0.3 || l < 0.12 || l > 0.9) continue;
      let hue = mx === r ? ((g - b) / (mx - mn)) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
      hue = (hue * 60 + 360) % 360;
      const bin = bins[Math.floor(hue / 30) % 12]; bin.n++; bin.r += r; bin.g += g; bin.b += b;
    }
    const hex = (x) => "#" + [x.r, x.g, x.b].map((v) => Math.round(v / x.n).toString(16).padStart(2, "0")).join("");
    const order = bins.map((x, i) => ({ x, i })).filter((o) => o.x.n > 0).sort((a, b) => b.x.n - a.x.n);
    if (!order.length) return null;
    const far = order.find((o) => Math.min(Math.abs(o.i - order[0].i), 12 - Math.abs(o.i - order[0].i)) >= 3);
    return [hex(order[0].x), far ? hex(far.x) : "#111111"];
  }

  // Files go in a folder named after the uploader (the storage rules require it).
  async function upload(bucket, blob) {
    const path = `${L.user.id}/${crypto.randomUUID()}.png`;
    const { error } = await sb.storage.from(bucket).upload(path, blob, { contentType: "image/png", upsert: false });
    if (error) throw error;
    return path;
  }

  async function pickLogo(input, f, formKey) {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const out = await shrink(file, 512);
      f.logoBlob = out.blob; f.logoUrl = out.url;
      const cols = logoColors(out.canvas);
      if (cols && !f.colorsEdited) { f.c1 = cols[0]; f.c2 = cols[1]; }
    } catch (e) { f.error = "That file couldn't be read as an image. Try a PNG or JPG."; }
    rerender(formKey);
  }

  function logoPicker(f, key) {
    return `<div class="logo-pick">
      ${f.logoUrl ? `<img class="logo logo-l" src="${f.logoUrl}" alt="Logo preview">` : `<span class="logo logo-l logo-empty">Logo</span>`}
      <label class="btn btn-small file-btn">${f.logoUrl ? "Change logo" : "Upload logo"}<input type="file" accept="image/*" data-logo="${key}" hidden></label>
    </div>`;
  }

  function colorPair(f, key) {
    return `<div class="colors">
      <label class="field"><span>Main colour</span><input type="color" data-f="${key}.c1" data-color="${key}" value="${f.c1}"></label>
      <label class="field"><span>Second colour</span><input type="color" data-f="${key}.c2" data-color="${key}" value="${f.c2}"></label>
    </div><small class="muted">Picked from the logo automatically. Change them if you like.</small>`;
  }

  // Players typed or pasted from a spreadsheet, one per line: name, then optionally
  // role, batting, bowling and jersey number, split by commas or tabs.
  const ROLE_WORDS = [[/keep|wk/i, "keeper"], [/all/i, "allrounder"], [/bowl/i, "bowler"], [/bat/i, "batter"]];
  function parsePlayers(text) {
    const out = [];
    for (const line of String(text || "").split(/\r?\n/)) {
      const cells = line.split(/\t|,|;/).map((c) => c.trim().replace(/^"|"$/g, ""));
      const name = cells[0];
      if (!name || name.length < 2 || /^(name|player|full name)$/i.test(name)) continue; // skips a header row
      const p = { full_name: name.slice(0, 60) };
      const roleCell = cells[1] || "";
      const role = ROLE_WORDS.find(([re]) => re.test(roleCell));
      if (role) p.role = role[1];
      if (/^l/i.test(cells[2] || "")) p.batting_style = "left"; else if (/^r/i.test(cells[2] || "")) p.batting_style = "right";
      if (cells[3]) p.bowling_style = cells[3].slice(0, 40);
      const j = parseInt(cells[4], 10);
      if (j >= 0 && j <= 999) p.jersey_no = j;
      out.push(p);
    }
    return out;
  }

  // ---------- New tournament ----------

  ui.screens.tnew = () => {
    const f = form("tnew", { kind: "tournament", overs: 20, custom: false, maxBowler: 4, c1: "#0F7A45", c2: "#0E1A14", fmt: "groups", go: 2 });
    const chips = ui.PRESETS.map(([l, n]) => `<button class="chip ${!f.custom && +f.overs === n ? "on" : ""}" data-act="tnew-overs" data-n="${n}">${l}</button>`).join("");
    const editing = !!f.editId;
    // Asked on every new tournament: sponsors added here go on every card the studio makes for it.
    const sps = f.sponsors || [];
    const spRow = (sp, i) => `<div class="sponsor-row">
        ${sp.url ? `<img src="${esc(sp.url)}" alt="Sponsor logo">` : `<span class="logo logo-empty">Logo</span>`}
        <div class="sp-fields"><input data-sponsor-name="${i}" value="${esc(sp.name || "")}" maxlength="40" placeholder="Sponsor name (optional)" aria-label="Sponsor ${i + 1} name">
        <button class="chip chip-title ${sp.title ? "on" : ""}" data-act="tnew-sponsor-title" data-i="${i}" aria-pressed="${!!sp.title}">${sp.title ? "★ Title sponsor" : "☆ Make title sponsor"}</button></div>
        <button class="chip-x" data-act="tnew-sponsor-remove" data-i="${i}" aria-label="Remove sponsor">✕</button></div>`;
    const sponsor = `<div class="card stack-s"><span class="eyebrow">Sponsors</span>
        <p class="small">Does this ${f.kind === "series" ? "series" : "tournament"} have sponsors?</p>
        <div class="chips"><button class="chip ${f.hasSponsors === true ? "on" : ""}" data-act="tnew-sponsor" data-v="1">Yes, add logos</button><button class="chip ${f.hasSponsors === false ? "on" : ""}" data-act="tnew-sponsor" data-v="0">No sponsors</button></div>
        ${f.hasSponsors ? `<small class="muted">Their logos go on every poster made for this ${f.kind === "series" ? "series" : "tournament"}: fifty cards, squads, VS, points table, leaders and the rest. The title sponsor goes big in a top corner, opposite the tournament logo; the others go along the bottom. Up to 5.</small>
        ${sps.map(spRow).join("")}
        ${sps.length < 5 ? `<label class="btn btn-small file-btn">+ Add sponsor logo<input type="file" accept="image/*" data-sponsor="1" hidden></label>` : ""}` : ""}
      </div>`;
    return bar(editing ? "Edit tournament" : "New tournament", editing ? "t-open" : "home", editing ? `data-id="${f.editId}"` : "") + `<section class="wrap stack">
      <div class="card stack-s">
        ${editing ? "" : `<div class="chips"><button class="chip ${f.kind === "tournament" ? "on" : ""}" data-act="tnew-kind" data-k="tournament">Tournament</button><button class="chip ${f.kind === "series" ? "on" : ""}" data-act="tnew-kind" data-k="series">Series (two teams)</button></div>`}
        ${field("Name", `<input id="tnew-name" data-f="tnew.name" value="${esc(f.name || "")}" placeholder="e.g. Winter Cup 2026" maxlength="80">`)}
        ${field("Short name", `<input id="tnew-short" data-f="tnew.short" value="${esc(f.short || "")}" placeholder="e.g. WC26" maxlength="12">`, "Shown on cards and score bars.")}
        ${field("Username", `<span class="handle-input"><span>@</span><input id="tnew-handle" data-f="tnew.handle" value="${esc(f.handle || "")}" placeholder="e.g. wintercup26" maxlength="25" autocapitalize="none" autocomplete="off" spellcheck="false"></span>`, "Teams search this to find the tournament and ask to join. Small letters, numbers and _ only.")}
      </div>
      ${editing ? `<div class="card stack-s"><span class="eyebrow">Join requests</span>
        <div class="chips"><button class="chip ${f.open !== false ? "on" : ""}" data-act="tnew-open" data-v="1">Teams can ask to join</button><button class="chip ${f.open === false ? "on" : ""}" data-act="tnew-open" data-v="0">Invite link only</button></div></div>` : ""}
      <div class="card stack-s"><span class="eyebrow">Logo and colours</span>${logoPicker(f, "tnew")}${colorPair(f, "tnew")}</div>
      <div class="card stack-s"><span class="eyebrow">Overs</span>
        <div class="chips">${chips}<button class="chip ${f.custom ? "on" : ""}" data-act="tnew-custom">Custom</button></div>
        ${f.custom ? field("Overs per side", `<input id="tnew-overs" data-f="tnew.overs" type="number" inputmode="numeric" min="1" max="100" value="${esc(f.overs)}">`) : ""}
        ${field("Max overs per bowler", `<input id="tnew-max" data-f="tnew.maxBowler" type="number" inputmode="numeric" min="1" value="${esc(f.maxBowler)}">`)}
        ${editing ? `<small class="muted">Changes apply to matches that haven't started.</small>` : ""}
      </div>
      ${f.kind === "series" ? "" : formatCard(f)}
      ${sponsor}
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="tnew-save" ${f.busy ? "disabled" : ""}>${f.busy ? (editing ? "Saving…" : "Creating…") : editing ? "Save" : "Create"}</button>
    </section>`;
  };

  // ---------- Tournament format: how the whole tournament runs, and who goes through ----------

  const FORMATS = [
    ["groups", "Groups, then knockouts", "Teams play in groups. The top teams of each group go to the knockouts."],
    ["leagueko", "League, then knockouts", "Everyone plays everyone in one table. The top teams go to the knockouts."],
    ["league", "League only", "Everyone plays everyone. Top of the table wins."],
    ["knockout", "Knockouts only", "Lose once and you're out, round by round to the final."],
  ];
  const GO = { groups: [[1, "Top 1"], [2, "Top 2"], [4, "Top 4"]], leagueko: [[2, "Top 2 (final)"], [4, "Top 4 (semi-finals)"], [8, "Top 8 (quarter-finals)"]] };
  const fmtOf = (t) => Object.assign({ type: "" }, (t && t.format) || {});

  function formatCard(f) {
    const type = f.fmt || "groups", go = GO[type];
    const chip = ([v, l]) => `<button class="chip ${type === v ? "on" : ""}" data-act="tnew-fmt" data-v="${v}">${l}</button>`;
    return `<div class="card stack-s"><span class="eyebrow">Format</span>
      <div class="chips">${FORMATS.map(chip).join("")}</div>
      <small class="muted">${esc(FORMATS.find(([v]) => v === type)[2])}</small>
      ${go ? `<span class="eyebrow">${type === "groups" ? "From each group, who goes through?" : "Who goes through?"}</span>
        <div class="chips">${go.map(([n, l]) => `<button class="chip ${+f.go === n ? "on" : ""}" data-act="tnew-go" data-n="${n}">${l}</button>`).join("")}</div>` : ""}
      ${f.editId ? `<small class="muted">You can change this later. Matches already played stay as they are.</small>` : ""}
    </div>`;
  }

  // Saved on its own so the rest of the tournament saves without migration 0019.
  async function saveFormat(id, f) {
    const type = f.fmt || "groups", format = { type };
    if (GO[type]) format.go = GO[type].some(([n]) => n === +f.go) ? +f.go : GO[type][1][0];
    const { error } = await sb.from("tournaments").update({ format }).eq("id", id);
    return error ? "The format needs a database update first." : "";
  }

  const cleanHandle = (h) => String(h || "").trim().replace(/^@+/, "").toLowerCase();

  // A tournament's sponsors as [{name, logo_path}]: the list from migration 0016, or the single sponsor from 0007.
  function sponsorsOf(t) {
    if (!t || t.show_sponsor === false) return [];
    if (Array.isArray(t.sponsors) && t.sponsors.length) return t.sponsors;
    return t.sponsor_name || t.sponsor_logo_path ? [{ name: t.sponsor_name || "", logo_path: t.sponsor_logo_path || "" }] : [];
  }

  // Sponsors save on their own so the rest of the tournament saves without migration 0016.
  // Returns "" or a note for the toast.
  async function saveSponsors(id, f) {
    const list = [];
    if (f.hasSponsors) {
      for (const sp of f.sponsors || []) {
        const logo_path = sp.blob ? await upload("logos", sp.blob) : sp.path || "";
        const name = (sp.name || "").trim().slice(0, 40);
        if (logo_path || name) list.push(Object.assign(name ? { name } : {}, logo_path ? { logo_path } : {}, sp.title ? { title: true } : {}));
      }
    }
    const on = list.length > 0, first = list[0] || {};
    // The 0007 columns are kept in step with the first sponsor, so older copies of the app still show one.
    const legacy = { show_sponsor: on, sponsor_name: first.name || null, sponsor_logo_path: first.logo_path || null };
    const r = await sb.from("tournaments").update(Object.assign({ sponsors: list }, legacy)).eq("id", id);
    if (!r.error) return "";
    const r2 = await sb.from("tournaments").update(legacy).eq("id", id);
    if (r2.error) return "Sponsors need a database update first.";
    return list.length > 1 ? "Only the first sponsor was saved: more need a database update first." : "";
  }

  async function saveTournament() {
    const f = form("tnew");
    const name = (f.name || "").trim();
    if (name.length < 2) { f.error = "Give the tournament a name."; return ui.render(); }
    const overs = parseInt(f.overs, 10);
    if (!(overs >= 1 && overs <= 100)) { f.error = "Overs per side must be between 1 and 100."; return ui.render(); }
    const handle = cleanHandle(f.handle);
    if (handle && !/^[a-z0-9_]{3,24}$/.test(handle)) { f.error = "The username needs 3 to 24 small letters, numbers or _."; return ui.render(); }
    f.busy = true; f.error = ""; ui.render();
    // The username and join setting need migration 0010; they save on their own so the rest works without it.
    const saveHandle = async (id) => {
      const upd = { handle: handle || null };
      if (f.editId) upd.open_to_requests = f.open !== false;
      const { error } = await sb.from("tournaments").update(upd).eq("id", id);
      if (!error) return "";
      return error.code === "23505" ? `@${handle} is already taken. Pick another username.` : "The username needs a database update first.";
    };
    try {
      const row = {
        name, short_name: (f.short || "").trim() || null, primary_color: f.c1, secondary_color: f.c2, overs_per_side: overs,
        max_overs_per_bowler: Math.max(1, parseInt(f.maxBowler, 10) || Math.ceil(overs / 5)),
      };
      if (f.logoBlob) row.logo_path = await upload("logos", f.logoBlob);
      if (f.editId) {
        const { error } = await sb.from("tournaments").update(row).eq("id", f.editId);
        if (error) throw error;
        const spErr = (await saveSponsors(f.editId, f)) || (L.tour && L.tour.t && L.tour.t.kind !== "series" ? await saveFormat(f.editId, f) : "");
        const hErr = await saveHandle(f.editId);
        if (hErr && handle) { f.busy = false; f.error = hErr; return ui.render(); }
        ui.toast(spErr ? `Saved. ${spErr}` : "Tournament saved");
        const id = f.editId;
        L.forms.tnew = null;
        loadMine();
        return openTour(id);
      }
      row.kind = f.kind;
      const { data, error } = await sb.from("tournaments").insert(row).select().single();
      if (error) throw error;
      const hErr = handle ? await saveHandle(data.id) : "";
      const spErr = (f.hasSponsors && (f.sponsors || []).length ? await saveSponsors(data.id, f) : "") || (f.kind !== "series" ? await saveFormat(data.id, f) : "");
      L.forms.tnew = null;
      loadMine();
      ui.toast(hErr || spErr ? `${data.name} created. ${hErr || spErr}` : `${data.name} created`);
      openTour(data.id);
    } catch (e) { f.busy = false; f.error = errText(e); ui.render(); }
  }

  // ---------- Tournament page ----------

  async function openTour(id, tab) {
    if (!L.tour || L.tour.id !== id) L.tour = { id, loading: true };
    ui.go("tour", { id, tab: tab || (L.tour.tab) || "matches" });
    L.tour.tab = ui.view().tab;
    const [t, teams, matches, roles, handed] = await Promise.all([
      sb.from("tournaments").select("*").eq("id", id).single(),
      sb.from("tournament_teams").select("group_name, teams(id, name, short_name, logo_path, primary_color, secondary_color, team_players(count))").eq("tournament_id", id),
      sb.from("matches").select("*").eq("tournament_id", id).order("starts_at", { ascending: true, nullsFirst: false }).order("created_at"),
      L.user ? sb.from("tournament_members").select("role").eq("tournament_id", id).eq("user_id", L.user.id) : Promise.resolve({ data: [] }),
      // Matches handed over to this user (migration 0012); none before that.
      L.user ? sb.from("match_scorers").select("match_id").eq("user_id", L.user.id) : Promise.resolve({ data: [] }),
    ]);
    const err = t.error || teams.error || matches.error || roles.error;
    L.tour = {
      id, tab: L.tour.tab, loading: false, error: err ? errText(err) : "",
      t: t.data, matches: matches.data || [], roles: (roles.data || []).map((r) => r.role),
      scoreMatches: handed.error ? [] : (handed.data || []).map((r) => r.match_id),
      teams: (teams.data || []).filter((r) => r.teams).map((r) => Object.assign({ group: r.group_name, count: (r.teams.team_players[0] || {}).count || 0 }, r.teams)),
    };
    rerender("tour");
  }

  const isOrganiser = () => L.tour && L.tour.roles.includes("organiser");
  // Who can open a match's cards: anyone with a role in the tournament (organiser, scorer, media
  // manager), a player in either XI, and whoever runs or captains either team.
  const canCards = (rec) => {
    if (!L.user || !rec || !rec.match.cloud) return false;
    if (L.tour && L.tour.id === rec.match.cloud.tournamentId && (L.tour.roles || []).length) return true;
    const c = rec.match.cloud, ids = [].concat(...(c.playerIds || []));
    if (L.me && ids.includes(L.me.id)) return true;
    return (L.myTeams || []).some((t) => t.manage && (c.teamIds || []).includes(t.id));
  };
  // Organisers and scorers score every match; someone handed a match scores just that one.
  const canScore = () => L.tour && (L.tour.roles.includes("organiser") || L.tour.roles.includes("scorer") || (L.tour.scoreMatches || []).includes(L.tour.curMatch));
  const teamById = (id) => (L.tour.teams || []).find((x) => x.id === id) || { name: "Team", short_name: "?" };

  ui.screens.tour = (view) => {
    const T = L.tour;
    if (!T || T.loading) return bar("Tournament") + `<p class="wrap muted">Loading…</p>`;
    if (T.error || !T.t) return bar("Tournament") + `<section class="wrap stack"><p class="error">${esc(T.error || "Tournament not found.")}</p><button class="btn" data-act="t-open" data-id="${T.id}">Try again</button></section>`;
    const t = T.t, tab = view.tab || "matches";
    const hero = `<div class="hero" style="--c1:${t.primary_color || "#0F7A45"};--c2:${t.secondary_color || "#0E1A14"}">
      ${badge(t, "l")}<div class="hero-text"><h2>${esc(t.name)}</h2>${t.handle ? `<p class="hero-handle">@${esc(t.handle)}</p>` : ""}<p>${t.kind === "series" ? "Series" : "Tournament"} · ${t.overs_per_side} over${t.overs_per_side === 1 ? "" : "s"} a side · ${T.teams.length} team${T.teams.length === 1 ? "" : "s"}</p></div></div>`;
    const tabList = [["matches", "Matches"], ["table", "Table"], ["stats", "Stats"], ["teams", "Teams"]]
      .concat(T.roles.length && CSA.studio ? [["cards", "Cards"]] : [], isOrganiser() ? [["people", "People"]] : []);
    const tabs = `<div class="tabs">${tabList
      .map(([k, l]) => `<button class="tab ${tab === k ? "on" : ""}" data-act="tour-tab" data-t="${k}">${l}</button>`).join("")}</div>`;
    let body;
    if (tab === "table") body = tableTab(T);
    else if (tab === "people") body = peopleTab(T);
    else if (tab === "cards" && CSA.studio) body = CSA.studio.tab(T);
    else if (tab === "stats") body = statsTab(T);
    else if (tab === "teams") {
      const groups = {};
      for (const tm of T.teams) (groups[tm.group || ""] = groups[tm.group || ""] || []).push(tm);
      const names = Object.keys(groups).sort();
      body = (T.teams.length ? names.map((g) => `${g ? `<h3 class="eyebrow">Group ${esc(g)}</h3>` : ""}<ul class="t-list">${groups[g].map((tm) => `<li><button class="t-row" data-act="team-open" data-id="${tm.id}">${badge(tm)}<span class="t-text"><b>${esc(tm.name)}</b><small>${tm.count} player${tm.count === 1 ? "" : "s"}</small></span><span class="chev" aria-hidden="true">›</span></button></li>`).join("")}</ul>`).join("")
        : `<p class="muted">No teams yet.${isOrganiser() ? " Add one, or share the invite link so captains add their own team." : ""}</p>`)
        + (isOrganiser() ? joinRequests(T)
          + (regClosed(T.t) ? `<button class="btn btn-primary" data-act="team-new">Add team</button>`
            : `<div class="row-2"><button class="btn btn-primary" data-act="team-new">Add team</button><button class="btn" data-act="t-invite">Invite teams</button></div>`)
          + (T.t.kind !== "series" && ["", "groups"].includes(fmtOf(T.t).type) && T.teams.length >= 3 ? `<button class="btn" data-act="t-groups">${T.teams.some((tm) => tm.group) ? "Change groups" : "Make groups"}</button>` : "")
          + regCard(T) : askToJoin(T));
    } else {
      const row = (m) => {
        const a = teamById(m.team1_id), b = teamById(m.team2_id);
        const when = m.starts_at ? new Date(m.starts_at).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "Date not set";
        const pill = m.status === "live" ? `<span class="pill pill-live">LIVE</span>` : m.status === "done" || m.status === "abandoned" ? `<span class="pill pill-done">${esc(m.result_text || (m.status === "abandoned" ? "Abandoned" : "Result"))}</span>`
          : m.status === "postponed" ? `<span class="pill pill-post">Postponed</span>` : `<span class="pill">${esc(when)}</span>`;
        const note = upcoming(m) && m.schedule_note ? `<small class="sched-note">${esc(m.schedule_note)}</small>` : "";
        return `<li><button class="t-row" data-act="m-open" data-id="${m.id}"><span class="vs">${badge(a)}<b>v</b>${badge(b)}</span>
          <span class="t-text"><b>${esc(a.short_name)} v ${esc(b.short_name)}</b><small>${esc([m.stage !== "group" ? STAGE_LABEL[m.stage] || "" : "", m.venue].filter(Boolean).join(" · ") || (m.match_no ? "Match " + m.match_no : ""))}</small>${note}${pill}</span></button></li>`;
      };
      // Matchups under each group; played ones stay in place with their result. Knockouts after.
      const groupOf = (m) => { const a = teamById(m.team1_id).group, b = teamById(m.team2_id).group; return m.stage === "group" && a && a === b ? a : null; };
      const anyGroup = T.matches.some(groupOf);
      let rows = "";
      if (anyGroup) {
        const byNo = (x, y) => (x.match_no || 1e9) - (y.match_no || 1e9);
        const gnames = [...new Set(T.teams.map((tm) => tm.group).filter(Boolean))].sort();
        const sec = (title, ms, sub) => ms.length ? `<div class="mu-head"><h3 class="eyebrow">${esc(title)}</h3>${sub ? `<small class="muted">${esc(sub)}</small>` : ""}</div><ul class="t-list">${ms.map(row).join("")}</ul>` : "";
        rows = gnames.map((g) => { const ms = T.matches.filter((m) => groupOf(m) === g).sort(byNo), done = ms.filter((m) => m.status === "done" || m.status === "abandoned").length;
          return sec(`Group ${g}`, ms, `${done} of ${ms.length} played`); }).join("")
          + sec("Knockouts", T.matches.filter((m) => ["quarter", "semi", "final"].includes(m.stage)))
          + sec("Other matches", T.matches.filter((m) => !groupOf(m) && !["quarter", "semi", "final"].includes(m.stage)));
      } else rows = T.matches.length ? `<ul class="t-list">${T.matches.map(row).join("")}</ul>` : "";
      body = (isOrganiser() ? nextRoundBanner(T) : "") + (rows ? rows : `<p class="muted">No matches yet.${isOrganiser() ? (T.teams.length < 2 ? " Add at least two teams first." : " Add the first fixture.") : ""}</p>`)
        + (isOrganiser() && T.teams.length >= 2 ? `<div class="row-2"><button class="btn btn-primary" data-act="match-new">New match</button>${fmtOf(T.t).type === "knockout" ? "" : `<button class="btn" data-act="fx-open">Auto fixtures</button>`}</div>` : "");
    }
    const edit = isOrganiser() ? `<button class="icon-btn" data-act="t-edit" aria-label="Edit tournament">${EDIT_ICON}</button>` : "";
    const share = `<button class="icon-btn" data-act="share" data-kind="t" data-id="${t.id}" data-title="${esc(t.name)}" aria-label="Share">${SHARE_ICON}</button>`;
    return `<header class="bar"><button class="icon-btn" data-act="home" aria-label="Back">←</button><h1>${esc(t.short_name || t.name)}</h1>${edit}${ui.followBtn ? ui.followBtn("tournament", t.id) : ""}${share}</header>`
      + hero + `<section class="wrap stack">${tabs}${body}</section>`;
  };

  // ---------- Teams joining: requests and invite links ----------

  async function loadRequests() {
    const T = L.tour;
    T.requests = null;
    const { data, error } = await sb.from("join_requests").select("id, note, created_at, teams(id, name, short_name, logo_path, primary_color, secondary_color, team_players(count))")
      .eq("tournament_id", T.id).eq("status", "pending").order("created_at");
    if (L.tour !== T) return;
    T.requests = error ? [] : data.filter((r) => r.teams); // no table yet (migration 0010) shows no requests
    rerender("tour");
  }

  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // Organisers see the teams waiting to join, with accept and decline.
  function joinRequests(T) {
    if (T.requests === undefined) { loadRequests(); T.requests = null; }
    if (!T.requests || !T.requests.length) return "";
    return `<h3 class="eyebrow">Asking to join</h3><ul class="t-list">${T.requests.map((r) => `<li class="t-row req-row">${badge(r.teams)}
        <span class="t-text"><b>${esc(r.teams.name)}</b><small>${plural((r.teams.team_players[0] || {}).count || 0, "player")}${r.note ? ` · “${esc(r.note)}”` : ""}</small></span>
        <span class="req-btns"><button class="btn btn-small" data-act="req-answer" data-id="${r.id}" data-ok="0">Decline</button><button class="btn btn-small btn-primary" data-act="req-answer" data-id="${r.id}" data-ok="1">Accept</button></span></li>`).join("")}</ul>`;
  }

  // Everyone else: a captain asks to put their team in. Teams of theirs already in, or
  // waiting, show their status; the card only shows while they have a team left to enter.
  function askToJoin(T) {
    if (L.user && T.requests === undefined) { loadRequests(); T.requests = null; }
    if (L.user && (L.myTeams == null || T.requests == null)) return ""; // still loading
    const name = esc(T.t.short_name || T.t.name);
    const inTour = new Set(T.teams.map((tm) => tm.id));
    // The rules only return requests this user sent or whose team they run.
    const waitIds = new Set((T.requests || []).map((r) => r.teams.id));
    const mine = L.myTeams || [];
    const playing = mine.filter((tm) => inTour.has(tm.id)).map((tm) => tm.name);
    const waiting = (T.requests || []).filter((r) => !inTour.has(r.teams.id)).map((r) => r.teams.name);
    const free = mine.filter((tm) => tm.manage && !inTour.has(tm.id) && !waitIds.has(tm.id));
    const runsAny = mine.some((tm) => tm.manage);
    let out = "";
    if (playing.length) out += `<p class="note">${esc(playing.join(", ").replace(/, ([^,]*)$/, " and $1"))} ${playing.length === 1 ? "is" : "are"} playing in ${name}.</p>`;
    if (waiting.length) out += `<p class="note">Waiting for the organiser to accept ${esc(waiting.join(", "))}.</p>`;
    // Every team they run is already in or waiting, or they play for a team that's in.
    if (L.user && (runsAny ? !free.length : playing.length)) return out;
    if (regClosed(T.t)) return out + `<p class="muted small">Team registration for ${name} is closed.</p>`;
    if (T.t.open_to_requests === false) return out + `<p class="muted small">Teams join this tournament by the organiser's invite link.</p>`;
    const another = playing.length || waiting.length;
    return out + `<div class="card stack-s join-card"><b>${another ? `Put another team in ${name}?` : `Want your team in ${name}?`}</b>
      <p class="muted small">Captains send a request, and the organiser accepts it.</p>
      <button class="btn btn-primary" data-act="tj-request">Ask to join</button></div>`;
  }

  // ---------- Team registration: open, closed, or open until a deadline (migration 0018) ----------

  const regClosed = (t) => !!t && (t.registration_closed === true || (!!t.registration_deadline && new Date(t.registration_deadline) <= new Date()));
  const whenText = (d) => d.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  // A date as the value a datetime-local input wants, in the phone's own time.
  const localInput = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  function regCard(T) {
    const t = T.t, f = form("reg", {});
    const dl = t.registration_deadline ? new Date(t.registration_deadline) : null, closed = regClosed(t);
    const line = t.registration_closed ? "Captains can't ask to join and the invite link stops working. You can still add a team yourself."
      : closed ? `Closed on ${esc(whenText(dl))}. You can still add a team yourself.`
      : dl ? `Captains can join until ${esc(whenText(dl))}. After that it closes by itself.`
      : "Captains can ask to join or use the invite link. Close it when the teams are final.";
    if (f.deadline === undefined) f.deadline = dl ? localInput(dl) : "";
    return `<div class="card stack-s reg-card"><div class="reg-head"><span class="eyebrow">Team registration</span><span class="pill ${closed ? "pill-closed" : "pill-done"}">${closed ? "Closed" : "Open"}</span></div>
      <p class="small">${line}</p>
      ${closed ? `<button class="btn" data-act="reg-set" data-v="open" ${f.busy ? "disabled" : ""}>Reopen registration</button>`
        : `<button class="btn btn-primary" data-act="reg-set" data-v="close" ${f.busy ? "disabled" : ""}>Close registration now</button>
      ${field("Registration deadline (optional)", `<input type="datetime-local" data-f="reg.deadline" value="${esc(f.deadline || "")}">`, "No new teams after this time.")}
      <div class="row-2"><button class="btn btn-small" data-act="reg-set" data-v="deadline" ${f.busy ? "disabled" : ""}>Save deadline</button>${dl ? `<button class="btn btn-small" data-act="reg-set" data-v="nodeadline" ${f.busy ? "disabled" : ""}>Remove deadline</button>` : ""}</div>`}
      ${status(f)}</div>`;
  }

  async function setRegistration(v) {
    const T = L.tour, f = form("reg");
    let upd;
    if (v === "close") upd = { registration_closed: true };
    else if (v === "open") upd = { registration_closed: false, registration_deadline: null };
    else if (v === "nodeadline") upd = { registration_deadline: null };
    else {
      const d = f.deadline ? new Date(f.deadline) : null;
      if (!d || isNaN(d)) { f.error = "Pick a date and time for the deadline."; return ui.render(); }
      if (d <= new Date()) { f.error = "The deadline has to be in the future. To stop teams now, tap Close registration now."; return ui.render(); }
      upd = { registration_deadline: d.toISOString() };
    }
    f.busy = true; f.error = ""; ui.render();
    const { data, error } = await sb.from("tournaments").update(upd).eq("id", T.id).select().single();
    f.busy = false;
    if (error) { f.error = /registration_/.test(error.message || "") ? "This needs a database update first. Ask the app admin." : errText(error); return ui.render(); }
    T.t = data; L.forms.reg = null;
    ui.toast(v === "close" ? "Team registration closed" : v === "open" ? "Team registration is open again" : v === "nodeadline" ? "Deadline removed" : `Registration closes ${whenText(new Date(data.registration_deadline))}`);
    rerender("tour");
  }

  // ---------- Groups: a random draw, or the organiser puts each team in a group ----------

  const GROUP_NAMES = "ABCDEFGH".split("");

  function shuffle(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  // Deals the teams out like cards, so group sizes differ by one at most.
  function drawGroups(teams, n) {
    const out = {};
    shuffle(teams).forEach((tm, i) => { out[tm.id] = GROUP_NAMES[i % n]; });
    return out;
  }

  function openGroups() {
    const T = L.tour;
    const now = {};
    for (const tm of T.teams) now[tm.id] = tm.group || "";
    const used = new Set(Object.values(now).filter(Boolean));
    const n = Math.max(2, Math.min(GROUP_NAMES.length, used.size || Math.min(4, Math.ceil(T.teams.length / 4))));
    L.forms.groups = { n, mode: "draw", pick: used.size ? now : {}, drawn: used.size > 0 };
    ui.go("groups");
  }

  ui.screens.groups = () => {
    const T = L.tour;
    if (!T || !T.t) return bar("Groups") + `<p class="wrap muted">Open a tournament first.</p>`;
    const f = form("groups", { n: 2, mode: "draw", pick: {} });
    // The organiser decides: 2 groups up to one per team (8 at most, A to H).
    const maxN = Math.min(GROUP_NAMES.length, Math.max(2, T.teams.length));
    const names = GROUP_NAMES.slice(0, f.n);
    const counts = Object.fromEntries(names.map((g) => [g, 0]));
    for (const tm of T.teams) if (counts[f.pick[tm.id]] !== undefined) counts[f.pick[tm.id]]++;
    const left = T.teams.filter((tm) => !names.includes(f.pick[tm.id]));
    const nChips = Array.from({ length: maxN - 1 }, (_, i) => i + 2)
      .map((k) => `<button class="chip ${f.n === k ? "on" : ""}" data-act="grp-n" data-n="${k}">${k}</button>`).join("");
    const mode = `<div class="chips seg"><button class="chip ${f.mode === "draw" ? "on" : ""}" data-act="grp-mode" data-m="draw">Random draw</button><button class="chip ${f.mode === "pick" ? "on" : ""}" data-act="grp-mode" data-m="pick">I'll pick the groups</button></div>`;
    let body;
    if (f.mode === "draw") {
      body = `<p class="muted small">The app shuffles the ${T.teams.length} teams and deals them into ${f.n} groups, so every group gets about the same number.</p>
        <button class="btn ${f.drawn ? "" : "btn-primary"}" data-act="grp-draw">${f.drawn ? "Draw again" : "Draw the groups"}</button>`
        + (f.drawn ? names.map((g) => `<h3 class="eyebrow">Group ${g}</h3><ul class="t-list">${T.teams.filter((tm) => f.pick[tm.id] === g)
          .map((tm) => `<li class="t-row">${badge(tm)}<span class="t-text"><b>${esc(tm.name)}</b></span></li>`).join("") || `<li class="muted small">No teams</li>`}</ul>`).join("") : "");
    } else {
      body = `<p class="muted small">Did the draw yourselves? Tap each team's group. ${left.length ? `${plural(left.length, "team")} still to place.` : "Every team has a group."}</p>
        <ul class="t-list grp-list">${T.teams.map((tm) => `<li class="t-row grp-row">${badge(tm)}<span class="t-text"><b>${esc(tm.name)}</b></span>
          <span class="grp-chips">${names.map((g) => `<button class="chip chip-s ${f.pick[tm.id] === g ? "on" : ""}" data-act="grp-put" data-id="${tm.id}" data-g="${g}" aria-label="Group ${g}">${g}</button>`).join("")}</span></li>`).join("")}</ul>
        <p class="muted small">${names.map((g) => `Group ${g}: ${counts[g]}`).join(" · ")}</p>`;
    }
    const played = T.matches.some((m) => m.stage === "group" && !upcoming(m));
    const small = names.filter((g) => counts[g] === 1);
    const ready = names.length && !left.length && names.every((g) => counts[g] > 0);
    return bar("Groups", "t-open", `data-id="${T.id}"`) + `<section class="wrap stack">
      <div class="card stack-s"><span class="eyebrow">How many groups?</span><div class="chips">${nChips}</div></div>
      ${mode}
      ${body}
      ${(f.mode === "pick" ? !left.length : f.drawn) && small.length ? `<p class="note">${small.map((g) => `Group ${g}`).join(" and ")} ${small.length === 1 ? "has" : "have"} only 1 team, so ${small.length === 1 ? "it" : "they"} can't play a group match. Fine if that's the plan.</p>` : ""}
      ${T.t.kind !== "series" && ["", "groups"].includes(fmtOf(T.t).type) ? koPlanCard(T, f) : ""}
      ${T.t.kind !== "series" ? `<p class="muted small">Saving puts every group's matchups in Matches. Matches already played stay as they are.</p>` : ""}
      ${played ? `<p class="note">Group matches have already started. Moving a team changes the points tables straight away.</p>` : ""}
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="grp-save" ${ready && !f.busy ? "" : "disabled"}>${f.busy ? "Saving…" : "Save groups"}</button>
      ${T.teams.some((tm) => tm.group) ? `<button class="link-btn danger-link" data-act="grp-clear">Remove all groups</button>` : ""}
    </section>`;
  };

  // After the groups: where the knockouts start, and how the teams are paired.
  function koPlanCard(T, f) {
    const sizes = GROUP_NAMES.slice(0, f.n).map((g) => T.teams.filter((tm) => f.pick[tm.id] === g).length).filter(Boolean);
    const min = sizes.length === f.n ? Math.min(...sizes) : Math.floor(T.teams.length / f.n);
    const starts = koStarts(f.n, min);
    if (!starts.length) return `<p class="muted small">With ${f.n} groups the knockouts can't make a 2, 4 or 8 team bracket. Add them yourself with New match.</p>`;
    const fm = fmtOf(T.t);
    if (f.go === undefined || !starts.some(([k]) => k === f.go)) f.go = starts.some(([k]) => k === fm.go) ? fm.go : (starts.find(([, st]) => st === "semi") || starts[0])[0];
    if (!f.pairing) f.pairing = fm.pairing || "icc";
    const example = f.n >= 2 && f.go >= 2 ? "A1 v B2, B1 v A2" : f.n >= 2 ? "A1 v B1" : "1 v 4, 2 v 3";
    return `<div class="card stack-s"><span class="eyebrow">After the groups</span>
      <div class="chips">${starts.map(([k, st]) => `<button class="chip ${f.go === k ? "on" : ""}" data-act="grp-go" data-k="${k}">${esc(STAGE_LABEL[st])}${st === "final" ? "" : "s"}</button>`).join("")}</div>
      <small class="muted">Top ${f.go} of each group go through.</small>
      <span class="eyebrow">Who plays who</span>
      <div class="chips">${PAIRING.map(([v, l]) => `<button class="chip ${f.pairing === v ? "on" : ""}" data-act="grp-pair" data-v="${v}">${l}</button>`).join("")}</div>
      <small class="muted">${f.pairing === "icc" ? `A group winner plays a runner-up from another group (${example}). You can still change any match.` : "You pick both teams of every knockout match when the groups are done."}</small></div>`;
  }

  async function saveGroups(clear) {
    const T = L.tour, f = form("groups");
    const names = GROUP_NAMES.slice(0, f.n);
    const next = Object.fromEntries(T.teams.map((tm) => [tm.id, clear ? null : f.pick[tm.id]]));
    if (!clear && T.teams.some((tm) => !names.includes(next[tm.id]))) { f.error = "Put every team in a group first."; return ui.render(); }
    const changed = T.teams.filter((tm) => (tm.group || null) !== next[tm.id]);
    f.busy = true; f.error = ""; ui.render();
    const res = await Promise.all(changed.map((tm) => sb.from("tournament_teams").update({ group_name: next[tm.id] }).eq("tournament_id", T.id).eq("team_id", tm.id)));
    f.busy = false;
    const bad = res.find((r) => r.error);
    if (bad) { f.error = errText(bad.error); return ui.render(); }
    L.forms.groups = null;
    if (!clear && f.go && T.t.kind !== "series" && ["", "groups"].includes(fmtOf(T.t).type)) {
      const format = Object.assign({}, fmtOf(T.t), { type: "groups", go: f.go, pairing: f.pairing || "icc" });
      const r = await sb.from("tournaments").update({ format }).eq("id", T.id);
      if (!r.error) T.t.format = format;
    }
    // Every group's matchups go straight into the fixtures. After a redraw, matchups not yet
    // played whose teams are now in different groups are taken out, and the new ones added.
    let made = 0, gone = 0;
    if (!clear && T.t.kind !== "series") {
      const g = (id) => next[id];
      const stale = T.matches.filter((m) => m.stage === "group" && upcoming(m) && g(m.team1_id) !== g(m.team2_id));
      if (stale.length) {
        const del = await sb.from("matches").delete().in("id", stale.map((m) => m.id));
        if (!del.error) { gone = stale.length; T.matches = T.matches.filter((m) => !stale.includes(m)); }
      }
      const plan = planFixtures(Object.assign({}, T, { teams: T.teams.map((tm) => Object.assign({}, tm, { group: next[tm.id] })) }), { legs: "1" });
      const r = await addMatchups(T, plan);
      if (!r.error) made = r.rows.length;
    }
    ui.toast(clear ? "Groups removed" : `${f.n} groups saved${made || gone ? `. Matchups updated: ${made} added${gone ? `, ${gone} removed` : ""}` : ""}`);
    openTour(T.id, "teams");
  }

  // ---------- Auto fixtures: every team plays every other team in its group ----------

  // Round-robin rounds by the circle method, so nobody plays twice in a row where it can be helped.
  function rounds(ids) {
    const a = ids.slice();
    if (a.length < 2) return [];
    if (a.length % 2) a.push(null);
    const n = a.length, out = [];
    for (let r = 0; r < n - 1; r++) {
      const round = [];
      for (let i = 0; i < n / 2; i++) {
        const x = a[i], y = a[n - 1 - i];
        if (x && y) round.push(r % 2 ? [y, x] : [x, y]);
      }
      out.push(round);
      a.splice(1, 0, a.pop());
    }
    return out;
  }

  // The fixture list the settings would make: groups play side by side, round by round,
  // and pairs already in the fixtures are left out.
  function planFixtures(T, f) {
    const groups = {};
    for (const tm of T.teams) (groups[tm.group || ""] = groups[tm.group || ""] || []).push(tm.id);
    const names = Object.keys(groups).sort();
    const legs = f.legs === "2" ? 2 : 1;
    const perGroup = names.map((g) => {
      const rs = rounds(groups[g]);
      return legs === 2 ? rs.concat(rs.map((r) => r.map(([x, y]) => [y, x]))) : rs;
    });
    const want = [];
    const most = Math.max(0, ...perGroup.map((r) => r.length));
    for (let r = 0; r < most; r++) for (const rs of perGroup) for (const p of rs[r] || []) want.push(p);
    // Leave out pairs already in the list (as many times as they're already there).
    const have = {};
    const key = (x, y) => [x, y].sort().join("|");
    for (const m of T.matches) if (m.stage === "group" || T.t.kind === "series") have[key(m.team1_id, m.team2_id)] = (have[key(m.team1_id, m.team2_id)] || 0) + 1;
    const fresh = want.filter(([x, y]) => { const k = key(x, y); if (have[k]) { have[k]--; return false; } return true; });
    return { groups: names, fresh, total: want.length };
  }

  const matchesText = (n, pre = "") => `${n} ${pre}match${n === 1 ? "" : "es"}`;

  function openFixtures() {
    L.forms.fx = { legs: "1" };
    ui.go("fixtures");
  }

  ui.screens.fixtures = () => {
    const T = L.tour;
    if (!T || !T.t) return bar("Auto fixtures") + `<p class="wrap muted">Open a tournament first.</p>`;
    const f = form("fx", { legs: "1" }), plan = planFixtures(T, f);
    const stage = T.t.kind === "series" ? "series" : "group";
    const chip = (k, v, l) => `<button class="chip ${f[k] === v ? "on" : ""}" data-act="fx-set" data-k="${k}" data-v="${v}">${l}</button>`;
    const grp = plan.groups.filter(Boolean);
    const list = plan.fresh.slice(0, 200).map(([x, y], i) => {
      const a = teamById(x), b = teamById(y);
      return `<li class="fx-row"><b>${esc(a.short_name)} v ${esc(b.short_name)}</b>${a.group ? `<small>Group ${esc(a.group)}</small>` : ""}</li>`;
    }).join("");
    return bar("Auto fixtures", "t-open", `data-id="${T.id}"`) + `<section class="wrap stack">
      <div class="card stack-s"><p class="muted small">Only the matchups are made. Set each match's date and time when you like, on the match card.</p><p class="small">${grp.length ? `Every team plays every other team in its group (${grp.map((g) => `Group ${esc(g)}`).join(", ")}).` : `Every team plays every other team once.`}${plan.groups.includes("") && grp.length ? " Teams with no group play each other." : ""}</p>
        <span class="eyebrow">Each pair plays</span><div class="chips">${chip("legs", "1", "Once")}${chip("legs", "2", "Twice")}</div></div>
      ${plan.fresh.length ? `<h2 class="eyebrow">${matchesText(plan.fresh.length, "new ")}${plan.total > plan.fresh.length ? ` · ${plan.total - plan.fresh.length} already in the fixtures` : ""}</h2><ul class="fx-list">${list}</ul>`
        : `<p class="note">${plan.total ? "All these matches are already in the fixtures." : "Add at least two teams (in the same group) first."}</p>`}
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="fx-save" ${plan.fresh.length && !f.busy ? "" : "disabled"}>${f.busy ? "Adding…" : `Add ${matchesText(plan.fresh.length)}`}</button>
      <p class="muted small">${stage === "group" ? "Knockout matches (semi-finals, final) are added with New match once the groups are done." : ""}</p>
    </section>`;
  };

  // Inserts the matchups a plan leaves; returns the error, if any, and how many were added.
  async function addMatchups(T, plan) {
    let no = Math.max(0, ...T.matches.map((m) => m.match_no || 0));
    const stage = T.t.kind === "series" ? "series" : "group";
    const rows = plan.fresh.map(([x, y]) => ({ tournament_id: T.id, team1_id: x, team2_id: y, stage, match_no: ++no }));
    if (!rows.length) return { rows };
    const { error } = await sb.from("matches").insert(rows);
    return { error, rows };
  }

  async function saveFixtures() {
    const T = L.tour, f = form("fx");
    const plan = planFixtures(T, f);
    if (!plan.fresh.length) return;
    f.busy = true; f.error = ""; ui.render();
    const { error, rows } = await addMatchups(T, plan);
    f.busy = false;
    if (error) { f.error = errText(error); return ui.render(); }
    L.forms.fx = null;
    ui.toast(`${matchesText(rows.length)} added`);
    openTour(T.id, "matches");
  }

  // ---------- Next round: from the group tables to the knockouts, then round to round ----------

  const KO = ["quarter", "semi", "final"];
  const KO_OF = { 8: "quarter", 4: "semi", 2: "final" };
  const isDone = (m) => m.status === "done" || m.status === "abandoned";
  const groupTeams = (T) => {
    const g = {};
    for (const tm of T.teams) (g[tm.group || ""] = g[tm.group || ""] || []).push(tm.id);
    return Object.keys(g).sort().map((k) => [k, g[k]]);
  };
  // How many go through from each group: read from the first knockout round once it exists, else 2.
  function qualifyCount(T) {
    const groups = groupTeams(T), first = KO.find((k) => T.matches.some((m) => m.stage === k));
    if (first && groups.length) {
      const n = T.matches.filter((m) => m.stage === first).length * 2;
      return Math.max(1, Math.round(n / groups.length));
    }
    return T.koQ || fmtOf(T.t).go || 2;
  }
  // Knockout starts on offer for n groups whose smallest has `min` teams: [go per group, stage].
  const koStarts = (n, min) => [1, 2, 4, 8].filter((k) => k <= min && KO_OF[k * n]).map((k) => [k, KO_OF[k * n]]).reverse();
  const PAIRING = [["icc", "ICC style"], ["pick", "Organiser picks"]];

  // Choices that make a proper bracket: 2, 4 or 8 teams in all.
  function qualifyChoices(T) {
    const groups = groupTeams(T), min = Math.min(...groups.map(([, ids]) => ids.length));
    return [1, 2, 3, 4, 8].filter((k) => k <= min && [2, 4, 8].includes(k * groups.length));
  }
  // Seeds: every group winner, then every runner-up, and so on. Seed i plays seed N-1-i,
  // so group winners meet runners-up from another group.
  function seedPairs(T, k) {
    const ms = tableMatches(T);
    const tables = groupTeams(T).map(([, ids]) => CSA.stats.pointsTable(ids, ms).map((r) => r.id));
    const seeds = [];
    for (let pos = 0; pos < k; pos++) for (const t of tables) if (t[pos]) seeds.push(t[pos]);
    const n = seeds.length, pairs = [];
    for (let i = 0; i < n / 2; i++) pairs.push([seeds[i], seeds[n - 1 - i]]);
    return pairs;
  }
  const winnerOf = (m) => m.winner_team_id || null;
  // What comes next: the knockouts after the groups, or the next round once one is finished.
  function nextRound(T) {
    const type = fmtOf(T.t).type;
    if (T.t.kind === "series" || type === "league") return null;
    const rounds = KO.map((k) => [k, T.matches.filter((m) => m.stage === k).sort((a, b) => (a.match_no || 0) - (b.match_no || 0) || String(a.created_at).localeCompare(String(b.created_at)))]).filter(([, ms]) => ms.length);
    if (!rounds.length) {
      if (type === "knockout") return KO_OF[T.teams.length] ? { kind: "draw", n: T.teams.length } : T.teams.length > 1 ? { kind: "drawhand", n: T.teams.length } : null;
      const group = T.matches.filter((m) => m.stage === "group");
      if (!group.length || !qualifyChoices(T).length) return null;
      return { kind: "groups", left: group.filter((m) => !isDone(m)).length };
    }
    const [stage, ms] = rounds[rounds.length - 1];
    if (stage === "final" || ms.length < 2) return null;
    const after = KO[KO.indexOf(stage) + 1];
    if (!ms.every(isDone)) return null;
    const winners = ms.map(winnerOf);
    if (winners.some((w) => !w)) return { kind: "stuck", stage };
    const pairs = [];
    for (let i = 0; i < winners.length; i += 2) pairs.push([winners[i], winners[i + 1]]);
    return { kind: "round", stage: after, pairs };
  }

  function nextRoundBanner(T) {
    const n = nextRound(T);
    if (!n) return "";
    if (n.kind === "draw") return `<div class="card stack-s next-card"><span class="eyebrow">Knockout draw</span><p class="small">${n.n} teams. The app pairs them at random for the ${esc(STAGE_LABEL[KO_OF[n.n]].toLowerCase())}${n.n > 2 ? "s" : ""}, and you can change any pairing.</p>
      <button class="btn btn-primary" data-act="nr-open">Make the draw</button></div>`;
    if (n.kind === "drawhand") return `<p class="note">Knockouts work out with 2, 4 or 8 teams. With ${n.n}, add the first round yourself with New match; after that the next rounds come here.</p>`;
    if (n.kind === "stuck") return `<p class="note">A ${esc(STAGE_LABEL[n.stage].toLowerCase())} has no winner yet (tie or no result). Play a super over, or add the next match yourself with New match.</p>`;
    if (n.kind === "round") {
      const vs = n.pairs.map(([a, b]) => `${esc(teamById(a).short_name)} v ${esc(teamById(b).short_name)}`).join(", ");
      return `<div class="card stack-s next-card"><span class="eyebrow">Next round</span><p class="small"><b>${esc(STAGE_LABEL[n.stage])}${n.pairs.length > 1 ? "s" : ""}:</b> ${vs}</p>
        <button class="btn btn-primary" data-act="nr-round">Add the ${esc(STAGE_LABEL[n.stage].toLowerCase())}${n.pairs.length > 1 ? "s" : ""}</button></div>`;
    }
    return `<div class="card stack-s next-card"><span class="eyebrow">Next round</span><p class="small">${n.left ? `${matchesText(n.left)} left in the group stage. You can still set up the knockouts now from the current tables.` : "The group stage is done. Pick who goes through and the app makes the knockouts."}</p>
      <button class="btn ${n.left ? "" : "btn-primary"}" data-act="nr-open">Make the knockouts</button></div>`;
  }

  async function addKnockouts(T, stage, pairs) {
    let no = Math.max(0, ...T.matches.map((m) => m.match_no || 0));
    const rows = pairs.map(([a, b]) => ({ tournament_id: T.id, team1_id: a, team2_id: b, stage, match_no: ++no }));
    return sb.from("matches").insert(rows);
  }

  // ICC style seeds, or empty slots for the organiser to fill.
  const nrPairs = (T, k, pairing) => pairing === "pick" ? seedPairs(T, k).map(() => ["", ""]) : seedPairs(T, k);

  function openNextRound() {
    const T = L.tour;
    if (fmtOf(T.t).type === "knockout") {
      const ids = shuffle(T.teams.map((tm) => tm.id)), pairs = [];
      for (let i = 0; i < ids.length; i += 2) pairs.push([ids[i], ids[i + 1]]);
      L.forms.nr = { draw: true, pairs };
      return ui.go("nextround");
    }
    const ch = qualifyChoices(T), want = qualifyCount(T);
    const k = ch.includes(want) ? want : ch.includes(2) ? 2 : ch[0];
    const pairing = fmtOf(T.t).pairing || "icc";
    L.forms.nr = { k, pairing, pairs: nrPairs(T, k, pairing) };
    ui.go("nextround");
  }

  ui.screens.nextround = () => {
    const T = L.tour;
    if (!T || !T.t) return bar("Knockouts") + `<p class="wrap muted">Open a tournament first.</p>`;
    const f = form("nr", {}), groups = groupTeams(T), ch = qualifyChoices(T);
    const stage = KO_OF[f.pairs.length * 2];
    const left = T.matches.filter((m) => m.stage === "group" && !isDone(m)).length;
    const opts = (sel) => `<option value="" ${sel ? "" : "selected"}>Pick a team</option>` + T.teams.map((tm) => `<option value="${tm.id}" ${tm.id === sel ? "selected" : ""}>${esc(tm.name)}${tm.group ? ` (${esc(tm.group)})` : ""}</option>`).join("");
    const used = f.pairs.flat().filter(Boolean), dup = used.some((id, i) => used.indexOf(id) !== i), empty = f.pairs.flat().some((x) => !x);
    return bar("Knockouts", "t-open", `data-id="${T.id}"`) + `<section class="wrap stack">
      ${f.draw ? `<div class="card stack-s"><span class="eyebrow">Knockout draw</span><p class="muted small">Paired at random. Draw again, or change any team below.</p><button class="btn" data-act="nr-redraw">Draw again</button></div>` : `<div class="card stack-s"><span class="eyebrow">${groups.length > 1 ? "How many go through from each group?" : "How many go through?"}</span>
        <div class="chips">${ch.map((k) => { const st = KO_OF[k * groups.length]; return `<button class="chip ${f.k === k ? "on" : ""}" data-act="nr-k" data-k="${k}">${esc(STAGE_LABEL[st])}${st === "final" ? "" : "s"} · top ${k}</button>`; }).join("")}</div>
        <span class="eyebrow">Who plays who</span>
        <div class="chips">${PAIRING.map(([v, l]) => `<button class="chip ${f.pairing === v ? "on" : ""}" data-act="nr-pair" data-v="${v}">${l}</button>`).join("")}</div>
        <p class="muted small">${f.pairs.length * 2} teams, so the first knockout round is the ${esc((STAGE_LABEL[stage] || "").toLowerCase())}${f.pairs.length > 1 ? "s" : ""}. ${groups.length > 1 ? "Group winners play runners-up from another group." : "1st plays the lowest, 2nd the next lowest, and so on."}</p></div>`}
      ${left ? `<p class="note">${matchesText(left)} left in the group stage, so the tables may still change.</p>` : ""}
      <h2 class="eyebrow">${esc(STAGE_LABEL[stage] || "Knockouts")}${f.pairs.length > 1 ? "s" : ""}</h2>
      <p class="muted small">${f.draw ? "" : f.pairing === "pick" ? "Pick both teams for every match." : "Change any team if your rules pair them differently."}</p>
      ${f.pairs.map(([a, b], i) => `<div class="card nr-pair"><span class="muted small">${esc(STAGE_LABEL[stage] || "Match")} ${f.pairs.length > 1 ? i + 1 : ""}</span>
        <select data-nr="${i}-0">${opts(a)}</select><b class="nr-v">v</b><select data-nr="${i}-1">${opts(b)}</select></div>`).join("")}
      ${dup ? `<p class="error small">A team is in two matches. Check the picks.</p>` : ""}
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="nr-save" ${f.busy || dup || empty ? "disabled" : ""}>${f.busy ? "Adding…" : `Add the ${esc((STAGE_LABEL[stage] || "match").toLowerCase())}${f.pairs.length > 1 ? "s" : ""}`}</button>
      <p class="muted small">When this round is done, the Matches tab offers the next one with the winners.</p>
    </section>`;
  };

  async function saveNextRound() {
    const T = L.tour, f = form("nr");
    const stage = KO_OF[f.pairs.length * 2];
    f.busy = true; f.error = ""; ui.render();
    const { error } = await addKnockouts(T, stage, f.pairs);
    f.busy = false;
    if (error) { f.error = errText(error); return ui.render(); }
    L.forms.nr = null;
    ui.toast(`${STAGE_LABEL[stage]}${f.pairs.length > 1 ? "s" : ""} added`);
    openTour(T.id, "matches");
  }

  async function saveRound() {
    const T = L.tour, n = nextRound(T);
    if (!n || n.kind !== "round") return;
    const { error } = await addKnockouts(T, n.stage, n.pairs);
    if (error) return ui.toast(errText(error));
    ui.toast(`${STAGE_LABEL[n.stage]}${n.pairs.length > 1 ? "s" : ""} added`);
    openTour(T.id, "matches");
  }

  // ---------- People: organisers, scorers and media ----------

  const ROLE_TEXT = { organiser: "Organiser", scorer: "Scorer", media: "Media manager" };
  const ROLE_HELP = { organiser: "can change everything", scorer: "can score and fix balls", media: "makes and shares cards, gets card alerts, can't score or edit" };

  async function loadPeople() {
    const T = L.tour;
    T.people = null; T.peopleError = "";
    const { data, error } = await sb.from("tournament_members").select("role, user_id, profiles(display_name)").eq("tournament_id", T.id).order("added_at");
    if (L.tour !== T) return;
    if (error) T.peopleError = errText(error); else T.people = data;
    rerender("tour");
  }

  function peopleTab(T) {
    if (T.people === undefined) { loadPeople(); T.people = null; }
    const f = form("people", { role: "scorer" });
    const list = T.people == null ? `<p class="muted">${T.peopleError ? esc(T.peopleError) : "Loading…"}</p>`
      : `<ul class="people">${T.people.map((m) => {
        const nm = (m.profiles && m.profiles.display_name) || "Member", me = L.user && m.user_id === L.user.id;
        return `<li class="person"><span class="avatar">${esc(nm.slice(0, 1).toUpperCase())}</span>
          <span class="t-text"><b>${esc(nm)}${me ? " (you)" : ""}</b><small>${ROLE_TEXT[m.role]} · ${ROLE_HELP[m.role]}</small></span>
          ${me ? "" : `<button class="icon-btn" data-act="person-remove" data-u="${m.user_id}" data-r="${m.role}" aria-label="Remove ${esc(nm)}">✕</button>`}</li>`;
      }).join("")}</ul>`;
    return list + `<div class="card stack-s">
      <span class="eyebrow">Add someone</span>
      <p class="muted small">They sign up in the app first, then you add them with the email they used.</p>
      ${field("Their email", `<input id="person-email" data-f="people.email" type="email" inputmode="email" autocomplete="off" value="${esc(f.email || "")}">`)}
      <div class="chips">${Object.keys(ROLE_TEXT).map((r) => `<button class="chip ${f.role === r ? "on" : ""}" data-act="person-role" data-r="${r}">${ROLE_TEXT[r]}</button>`).join("")}</div>
      <p class="muted small">${ROLE_TEXT[f.role]}: ${ROLE_HELP[f.role]}.</p>
      ${status(f)}
      <button class="btn btn-primary" data-act="person-add" ${f.busy ? "disabled" : ""}>${f.busy ? "Adding…" : `Add as ${ROLE_TEXT[f.role].toLowerCase()}`}</button></div>`;
  }

  async function addPerson() {
    const f = form("people");
    f.email = ((document.getElementById("person-email") || {}).value || f.email || "").trim();
    if (!/^\S+@\S+\.\S+$/.test(f.email)) { f.error = "Enter the email they signed up with."; return ui.render(); }
    f.busy = true; f.error = ""; ui.render();
    const { data, error } = await sb.rpc("add_member_by_email", { t: L.tour.id, member_email: f.email, member_role: f.role });
    f.busy = false;
    if (error) { f.error = error.message; return ui.render(); }
    ui.toast(`${data.display_name || f.email} added as ${ROLE_TEXT[f.role].toLowerCase()}`);
    L.forms.people = { role: f.role };
    loadPeople();
  }

  // ---------- Points table and leaders ----------

  const nrrText = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(3);
  // Group matches decide the table; in a series every match counts.
  const tableMatches = (T) => T.matches.filter((m) => T.t.kind === "series" || m.stage === "group");

  const STAGE_LABEL = { quarter: "Quarter-final", semi: "Semi-final", final: "Final", series: "Series", other: "" };

  // Knockout rounds side by side: quarter-finals, semi-finals, final. The winner of each tie is bold.
  function knockouts(T) {
    const rounds = [["quarter", "Quarter-finals"], ["semi", "Semi-finals"], ["final", "Final"]]
      .map(([k, l]) => [l, T.matches.filter((m) => m.stage === k)]).filter(([, ms]) => ms.length);
    if (!rounds.length) return "";
    const side = (m, i) => {
      const id = i ? m.team2_id : m.team1_id, tm = teamById(id);
      const inn = m.summary && m.summary.innings ? m.summary.innings.find((x) => x.team === i) : null;
      const won = m.winner_team_id === id, lost = (m.status === "done" || m.status === "abandoned") && m.winner_team_id && !won;
      return `<span class="ko-side ${won ? "won" : ""} ${lost ? "lost" : ""}">${badge(tm)}<b>${esc(tm.short_name)}</b><span class="ko-score">${inn ? `${inn.runs}/${inn.wickets}` : ""}</span></span>`;
    };
    const col = ([label, ms]) => `<div class="ko-round"><h3 class="eyebrow">${label}</h3>${ms.map((m) => `<button class="ko-match" data-act="m-open" data-id="${m.id}">
        ${side(m, 0)}${side(m, 1)}<small>${m.status === "live" ? `<span class="pill pill-live">LIVE</span>` : m.status === "done" || m.status === "abandoned" ? esc(m.result_text || (m.status === "abandoned" ? "Abandoned" : "")) : m.status === "postponed" ? "Postponed" : m.starts_at ? esc(new Date(m.starts_at).toLocaleDateString([], { day: "numeric", month: "short" })) : "Date not set"}</small></button>`).join("")}</div>`;
    return `<h2 class="eyebrow">Knockouts</h2><div class="ko">${rounds.map(col).join("")}</div>`;
  }

  function tableTab(T) {
    if (T.teams.length < 2) return `<p class="muted">The table shows up once there are teams and results.</p>`;
    if (T.t.kind !== "series" && !T.matches.some((m) => m.stage === "group") && T.matches.some((m) => STAGE_LABEL[m.stage])) return knockouts(T);
    const groups = {};
    for (const tm of T.teams) (groups[tm.group || ""] = groups[tm.group || ""] || []).push(tm.id);
    const ms = tableMatches(T);
    // A team's last five results, oldest first.
    const formOf = (id) => ms.filter((m) => (m.team1_id === id || m.team2_id === id) && (m.status === "done" || m.status === "abandoned"))
      .sort((x, y) => String(x.starts_at || "").localeCompare(String(y.starts_at || ""))).slice(-5)
      .map((m) => m.status === "abandoned" ? "N" : !m.winner_team_id ? "T" : m.winner_team_id === id ? "W" : "L");
    const tables = Object.keys(groups).sort().map((g) => {
      const rows = CSA.stats.pointsTable(groups[g], ms), q = rows.length > 2 && !["league", "knockout"].includes(fmtOf(T.t).type) ? Math.min(qualifyCount(T), rows.length - 1) : 0;
      const showT = rows.some((r) => r.t), showNr = rows.some((r) => r.nr), n = 3 + (showT ? 1 : 0) + (showNr ? 1 : 0);
      const cols = `--n:${n}`;
      const head = `<div class="pt-cols" style="${cols}"><span>Team</span><span>P</span><span>W</span><span>L</span>${showT ? "<span>T</span>" : ""}${showNr ? "<span>NR</span>" : ""}<span>NRR</span><span>Pts</span></div>`;
      const body = rows.map((r, i) => {
        const tm = teamById(r.id), f = formOf(r.id);
        const form = f.length ? `<span class="pt-form">${f.map((c) => `<i class="f-${c}">${c}</i>`).join("")}</span>` : "";
        return `<div class="pt-row${i < q ? " q" : ""}${i === q - 1 ? " cut" : ""}" style="${cols};--c1:${tm.primary_color || "#0F7A45"}">
          <span class="pt-team"><span class="pos">${i + 1}</span>${badge(tm)}<span class="pt-name"><b>${esc(tm.short_name)}</b><small>${esc(tm.name)}</small>${form}</span></span>
          <span>${r.p}</span><span>${r.w}</span><span>${r.l}</span>${showT ? `<span>${r.t}</span>` : ""}${showNr ? `<span>${r.nr}</span>` : ""}<span class="pt-nrr">${nrrText(r.nrr)}</span><span class="pt-pts">${r.pts}</span></div>`;
      }).join("");
      return `<section class="ptable"><header class="ptable-head"><h3>${g ? `Group ${esc(g)}` : "Standings"}</h3>${q ? `<span>Top ${q} go through</span>` : ""}</header>${head}${body}</section>`;
    }).join("");
    const done = ms.filter((m) => m.status === "done" || m.status === "abandoned").length;
    return tables + `<p class="muted small">${done ? `From ${done} finished match${done === 1 ? "" : "es"}.` : "No results yet."} Win 2 points, tie or no result 1. NRR counts an all-out side as facing its full overs.</p>` + knockouts(T);
  }

  const STAT_KINDS = [["runs", "Most runs"], ["wickets", "Most wickets"], ["scores", "Highest score"], ["figures", "Best bowling"], ["sixes", "Most sixes"], ["fours", "Most fours"]];

  function statsTab(T) {
    const L2 = CSA.stats.leaders(T.matches);
    if (!L2.runs.length) return `<p class="muted">Run and wicket leaders show up after the first finished match.</p>`;
    const kind = T.statKind || "runs";
    const row = (x, i, big, small) => {
      const tm = teamById(x.teamId);
      const inner = `<span class="pos">${i + 1}</span>${badge(tm)}
        <span class="t-text"><b>${esc(x.name)}</b><small>${esc(tm.short_name)} · ${small}</small></span><span class="leader-n">${big}</span>`;
      return `<li class="leader${i === 0 ? " leader-top" : ""}">${x.id ? `<button class="leader-btn" data-act="p-open" data-id="${x.id}">${inner}</button>` : inner}</li>`;
    };
    const vs = (x) => `v ${esc(teamById(x.vsId).short_name)}`;
    const lists = {
      runs: () => L2.runs.map((x, i) => row(x, i, x.runs,
        `${x.inns} inn · SR ${x.sr.toFixed(1)}${x.avg != null ? ` · Avg ${x.avg.toFixed(1)}` : ""} · Best ${x.best}${x.bestOut ? "" : "*"}`)),
      wickets: () => L2.wickets.filter((x) => x.wickets > 0).map((x, i) => row(x, i, x.wickets,
        `${x.overs} ov · Econ ${x.econ.toFixed(2)} · Best ${x.bestW}/${x.bestR}`)),
      scores: () => L2.scores.map((x, i) => row(x, i, `${x.runs}${x.out ? "" : "*"}`, `${vs(x)} · ${x.balls} ball${x.balls === 1 ? "" : "s"}`)),
      figures: () => L2.figures.map((x, i) => row(x, i, `${x.wickets}/${x.runs}`, `${vs(x)} · ${x.overs} ov`)),
      sixes: () => L2.sixes.map((x, i) => row(x, i, x.sixes, `${x.runs} runs · ${x.inns} inn`)),
      fours: () => L2.fours.map((x, i) => row(x, i, x.fours, `${x.runs} runs · ${x.inns} inn`)),
    };
    const items = lists[kind]().slice(0, 10).join("");
    const chips = STAT_KINDS.map(([k, l]) => `<button class="chip ${k === kind ? "on" : ""}" data-act="stat-kind" data-k="${k}">${l}</button>`).join("");
    return `<div class="chips chips-scroll">${chips}</div>
      ${items ? `<ol class="leaders">${items}</ol>` : `<p class="muted">Nothing here yet.</p>`}`;
  }

  // ---------- New team ----------

  // A team made by anyone from the Teams tab, or added to a tournament by its organiser (f.tourId).
  // Group picker on the team forms. Only shown once the tournament has groups (made on the
  // Groups screen), and only offers those groups, so a late team lands in a real group.
  function groupField(name, value) {
    const T = L.tour, used = T ? [...new Set(T.teams.map((tm) => tm.group).filter(Boolean))].sort() : [];
    if (!used.length) return "";
    const opts = [["", "No group"]].concat(used.map((g) => [g, `Group ${g}`]));
    return field("Group", `<select id="${name}-group" data-f="${name}.group">${opts.map(([v, l]) => `<option value="${esc(v)}" ${(value || "") === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`);
  }

  ui.screens.teamnew = () => {
    const f = form("teamnew", {}), inTour = !!f.tourId;
    if (!f.c1) Object.assign(f, { c1: "#0F7A45", c2: "#0E1A14", withMe: !inTour });
    const count = parsePlayers(f.players).length;
    const back = inTour ? bar("Add team", "t-open", `data-id="${f.tourId}"`) : bar("Create team", "home");
    const me = !inTour ? `<label class="check check-card"><input type="checkbox" data-withme="1" ${f.withMe && L.me ? "checked" : ""} ${L.me ? "" : "disabled"}>
        <span><b>I play for this team</b><small class="muted">${L.me ? `${esc(L.me.full_name)} joins the squad as captain.` : "Set up your player profile first to add yourself."}</small></span></label>` : "";
    return back + `<section class="wrap stack">
      <div class="card stack-s">
        ${field("Team name", `<input id="team-name" data-f="teamnew.name" value="${esc(f.name || "")}" maxlength="60" placeholder="e.g. Shapla Strikers">`)}
        ${field("Short name", `<input id="team-short" data-f="teamnew.short" value="${esc(f.short || "")}" maxlength="5" placeholder="${esc(ui.shortName(f.name || "Team"))}">`)}
        ${inTour ? groupField("teamnew", f.group) : ""}
      </div>
      <div class="card stack-s"><span class="eyebrow">Logo and colours</span>${logoPicker(f, "teamnew")}${colorPair(f, "teamnew")}</div>
      ${me}
      <div class="card stack-s">${field(inTour ? "Players, one per line" : "Other players (optional)", `<textarea id="team-players" data-f="teamnew.players" rows="7" placeholder="${inTour ? "Captain first" : "One name per line"}">${esc(f.players || "")}</textarea>`, `<span data-count>${count} players</span>. ${inTour ? "The first name is the captain. " : "You can also send players an invite link after, and they add themselves. "}Rows from a spreadsheet work too: name, role, batting (R/L), bowling, jersey.`)}
        <label class="btn btn-small file-btn">Import a CSV file<input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" data-csv="teamnew" hidden></label></div>
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="team-save" ${f.busy ? "disabled" : ""}>${f.busy ? "Saving…" : inTour ? "Add team" : "Create team"}</button>
    </section>`;
  };

  // Creates the players and puts them in the team, keeping the typed order: it becomes the
  // batting order offered when a match starts.
  async function addPlayers(teamId, players) {
    const made = await sb.from("players").insert(players).select("id, full_name");
    if (made.error) throw made.error;
    const ids = players.map((p) => { const i = made.data.findIndex((x) => x.full_name === p.full_name); return made.data.splice(i, 1)[0].id; });
    for (const [i, player_id] of ids.entries()) {
      // One at a time so joined_at keeps the order.
      const link = await sb.from("team_players").insert({ team_id: teamId, player_id, joined_at: new Date(Date.now() + i).toISOString() });
      if (link.error) throw link.error;
    }
    return ids;
  }

  async function saveTeam() {
    const f = form("teamnew"), inTour = !!f.tourId;
    const name = (f.name || "").trim();
    const players = parsePlayers(f.players);
    const withMe = !inTour && f.withMe && L.me;
    if (name.length < 2) { f.error = "Give the team a name."; return ui.render(); }
    if (inTour && players.length < 2) { f.error = "Add at least 2 players, one per line."; return ui.render(); }
    f.busy = true; f.error = ""; ui.render();
    try {
      const logo_path = f.logoBlob ? await upload("logos", f.logoBlob) : null;
      const team = await sb.from("teams").insert({
        name, short_name: ((f.short || "").trim() || ui.shortName(name)).slice(0, 5).toUpperCase(), logo_path,
        primary_color: f.c1, secondary_color: f.c2,
      }).select().single();
      if (team.error) throw team.error;
      if (withMe) {
        const r = await sb.from("team_players").insert({ team_id: team.data.id, player_id: L.me.id });
        if (r.error) throw r.error;
      }
      const ids = players.length ? await addPlayers(team.data.id, players) : [];
      const captain = withMe ? L.me.id : ids[0];
      if (captain) await sb.from("teams").update({ captain_player_id: captain }).eq("id", team.data.id);
      if (inTour) {
        const joined = await sb.from("tournament_teams").insert({ tournament_id: f.tourId, team_id: team.data.id, group_name: (f.group || "").trim() || null });
        if (joined.error) throw joined.error;
      }
      L.forms.teamnew = null;
      ui.toast(inTour && players.length < XI_MIN ? `${name} added. Add ${XI_MIN - players.length} more player${XI_MIN - players.length === 1 ? "" : "s"} before match day: a playing XI needs ${XI_MIN} to ${XI_MAX}.`
        : `${name} ${inTour ? "added" : "created"}`);
      await loadMyTeams();
      if (inTour) return openTour(f.tourId, "teams");
      if (CSA.hub && CSA.hub.afterTeamCreated(team.data.id)) return;
      CSA.squad.openTeam(team.data.id, "tab");
    } catch (e) { f.busy = false; f.error = errText(e); ui.render(); }
  }

  // ---------- New match ----------

  ui.screens.matchnew = () => {
    const T = L.tour, f = form("matchnew", { team1: T.teams[0].id, team2: T.teams[1].id, stage: T.t.kind === "series" ? "series" : "group" });
    const opts = (sel) => `<option value="" ${sel ? "" : "selected"}>Pick a team</option>` + T.teams.map((tm) => `<option value="${tm.id}" ${tm.id === sel ? "selected" : ""}>${esc(tm.name)}</option>`).join("");
    const stages = [["group", "Group"], ["quarter", "Quarter-final"], ["semi", "Semi-final"], ["final", "Final"], ["series", "Series match"], ["other", "Other"]];
    return bar("New match", "t-open", `data-id="${T.id}"`) + `<section class="wrap stack"><div class="card stack-s">
      ${field("Team 1", `<select id="m-team1" data-f="matchnew.team1">${opts(f.team1)}</select>`)}
      ${field("Team 2", `<select id="m-team2" data-f="matchnew.team2">${opts(f.team2)}</select>`)}
      ${field("Stage", `<select id="m-stage" data-f="matchnew.stage">${stages.map(([v, l]) => `<option value="${v}" ${v === f.stage ? "selected" : ""}>${l}</option>`).join("")}</select>`)}
      ${field("Match number (optional)", `<input id="m-no" data-f="matchnew.no" type="number" inputmode="numeric" min="1" value="${esc(f.no || "")}">`)}
      ${field("Date and time (optional)", `<input id="m-when" data-f="matchnew.when" type="datetime-local" value="${esc(f.when || "")}">`)}
      ${field("Ground (optional)", `<input id="m-venue" data-f="matchnew.venue" value="${esc(f.venue || "")}" maxlength="80">`)}
      </div>${status(f)}
      <button class="btn btn-primary btn-big" data-act="match-save" ${f.busy ? "disabled" : ""}>${f.busy ? "Saving…" : "Add match"}</button></section>`;
  };

  async function saveMatch() {
    const f = form("matchnew");
    if (!f.team1 || !f.team2) { f.error = "Pick both teams."; return ui.render(); }
    if (f.team1 === f.team2) { f.error = "Pick two different teams."; return ui.render(); }
    const pair = (m) => (m.team1_id === f.team1 && m.team2_id === f.team2) || (m.team1_id === f.team2 && m.team2_id === f.team1);
    const a = teamById(f.team1), b = teamById(f.team2);
    if (f.stage === "group" && a.group && b.group && a.group !== b.group
      && !confirm(`${a.name} is in Group ${a.group} and ${b.name} is in Group ${b.group}. Add a group match between them anyway?`)) return;
    if (L.tour.matches.some((m) => pair(m) && m.stage === f.stage && m.status !== "abandoned")
      && !confirm(`${a.name} v ${b.name} is already in the fixtures. Add it again?`)) return;
    f.busy = true; f.error = ""; ui.render();
    const { error } = await sb.from("matches").insert({
      tournament_id: L.tour.id, team1_id: f.team1, team2_id: f.team2, stage: f.stage,
      match_no: parseInt(f.no, 10) || null, venue: (f.venue || "").trim() || null,
      starts_at: f.when ? new Date(f.when).toISOString() : null,
    });
    if (error) { f.busy = false; f.error = errText(error); return ui.render(); }
    L.forms.matchnew = null;
    ui.toast("Match added");
    openTour(L.tour.id, "matches");
  }

  // ---------- Start, score and watch a tournament match ----------

  function rulesOf(t) {
    return { oversPerSide: t.overs_per_side, ballsPerOver: t.balls_per_over || 6, maxOversPerBowler: t.max_overs_per_bowler || Math.ceil(t.overs_per_side / 5) };
  }

  async function openMatch(id) {
    const m = L.tour.matches.find((x) => x.id === id);
    if (!m) return;
    L.tour.curMatch = m.id;
    const local = S.get(m.id);
    if (local && canScore() && !local.readOnly && !local.handedOver) return ui.openMatch(local);
    if (upcoming(m)) {
      // Media managers go straight to the match announcement card.
      if (!canScore()) return L.tour.roles.length && CSA.studio ? CSA.studio.openVersus(m.id, "tour")
        : ui.toast(m.status === "postponed" ? `Postponed${m.schedule_note ? `: ${m.schedule_note}` : ""}. New date to come.` : "This match hasn't started yet.");
      return startForm(m);
    }
    // Called off before a ball: organisers can set a new date and replay it.
    if (m.status === "abandoned" && !m.lineups) return canScore() ? startForm(m) : ui.toast(m.result_text || "This match was abandoned.");
    await watchMatch(m);
  }

  // Loads a match from the server: for fans to follow, or for a scorer picking it up on another phone.
  async function watchMatch(m, quiet) {
    if (!quiet) ui.toast("Loading match…");
    const ids = [].concat(...((m.lineups && m.lineups.teams) || []).map((x) => x.players.concat(x.subs || [])));
    // The balls come with the match's sync version in one request (migration 0017), so a
    // scorer picking the match up here can't overwrite balls saved after it loaded them.
    const oldEvents = () => sb.from("match_events").select("seq, event").eq("match_id", m.id).order("seq")
      .then(({ data, error }) => { if (error) throw error; return { events: data.map((r) => r.event), version: null }; });
    const [players, events] = await Promise.all([
      sb.from("players").select("id, full_name").in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]),
      (L.noSyncRpc ? oldEvents() : serverEvents(m.id).catch((e) => { if (!/events_version/.test(e.message || "")) throw e; L.noSyncRpc = true; return oldEvents(); }))
        .then((data) => ({ data }), (error) => ({ error })),
    ]);
    if (players.error || events.error) return ui.toast(errText(players.error || events.error));
    const names = new Map(players.data.map((p) => [p.id, p.full_name]));
    const rec = buildRec(m, m.lineups.teams.map((x) => x.players.map((pid) => names.get(pid) || "Player")),
      m.lineups.teams.map((x) => (x.subs || []).map((pid) => names.get(pid) || "Player")));
    rec.events = events.data.events;
    rec.syncVersion = events.data.version;
    rec.synced = rec.events.map((e) => JSON.stringify(e));
    rec.cloudStatus = m.status;
    rec.cloudResult = m.result_text || null;
    // After handing the match over, this phone only watches until the user takes it back.
    const before = S.get(m.id);
    rec.handedOver = !!(before && before.handedOver);
    rec.readOnly = !canScore() || rec.handedOver;
    if (canScore()) S.save(rec);
    ui.openMatch(rec);
  }

  function buildRec(m, playerNames, subNames) {
    const team = (id, i) => {
      const t = teamById(id), x = { name: t.name, short: t.short_name, players: playerNames[i] };
      if (subNames && subNames[i] && subNames[i].length) x.subs = subNames[i];
      return x;
    };
    return {
      match: {
        id: m.id, createdAt: Date.now(), teams: [team(m.team1_id, 0), team(m.team2_id, 1)],
        battingFirst: m.batting_first || 0, toss: m.toss || { winner: 0, decision: "bat" }, rules: m.rules && m.rules.oversPerSide ? m.rules : rulesOf(L.tour.t),
        info: { tournament: L.tour && L.tour.t ? L.tour.t.name : null, venue: m.venue || null, startsAt: m.starts_at || null },
        cloud: { matchId: m.id, tournamentId: m.tournament_id, stage: m.stage || null, teamIds: [m.team1_id, m.team2_id], playerIds: m.lineups ? m.lineups.teams.map((x) => x.players) : null },
      },
      events: [],
    };
  }

  // A playing XI is 9 to 11 players; up to two more sit out as the 12th and 13th men.
  const XI_MIN = 9, XI_MAX = 11, SUB_NAMES = ["12th man", "13th man"];

  async function startForm(m) {
    L.forms.mstart = { match: m, loading: true, toss: 0, decision: "bat", xr: ui.extrasRules.load(m.tournament_id) };
    ui.go("mstart");
    const { data, error } = await sb.from("team_players").select("team_id, joined_at, players(id, full_name)").in("team_id", [m.team1_id, m.team2_id]).order("joined_at");
    const f = L.forms.mstart;
    f.loading = false;
    if (error) f.error = errText(error);
    else {
      f.squads = [m.team1_id, m.team2_id].map((tid) => data.filter((r) => r.team_id === tid && r.players).map((r) => r.players));
      // The first 11 play; the next two are the 12th and 13th men. The scorer can change both.
      f.picked = f.squads.map((sq) => sq.map((_, j) => j < XI_MAX));
      f.subs = f.squads.map((sq) => [XI_MAX, XI_MAX + 1].map((j) => (j < sq.length ? j : null)));
    }
    rerender("mstart");
  }

  ui.screens.mstart = () => {
    const f = L.forms.mstart, m = f.match, teams = [teamById(m.team1_id), teamById(m.team2_id)];
    const head = bar("Start match", "t-open", `data-id="${L.tour.id}"`);
    if (f.loading) return head + `<p class="wrap muted">Loading squads…</p>`;
    const squad = (i) => {
      const n = f.picked[i].filter(Boolean).length, full = n >= XI_MAX;
      const left = f.squads[i].map((p, j) => [p, j]).filter(([, j]) => !f.picked[i][j]);
      const subPick = (k) => `<label class="field"><span>${SUB_NAMES[k]}</span><select data-sub="${i}-${k}">
        <option value="">None</option>${left.map(([p, j]) => `<option value="${j}" ${f.subs[i][k] === j ? "selected" : ""}>${esc(p.full_name)}</option>`).join("")}</select></label>`;
      const count = n < XI_MIN ? `<small class="error">${n} picked. Pick at least ${XI_MIN}.</small>`
        : `<small class="muted">${n} of ${XI_MAX} picked${full ? ". Untick one to swap a player in." : ""}</small>`;
      return `<fieldset class="card stack-s"><legend class="eyebrow">${esc(teams[i].name)} playing XI</legend>
      ${f.squads[i].map((p, j) => `<label class="check"><input type="checkbox" data-pick="${i}-${j}" ${f.picked[i][j] ? "checked" : full ? "disabled" : ""}> ${esc(p.full_name)}</label>`).join("") || `<p class="muted">No players in this team.</p>`}
      ${count}${left.length ? subPick(0) + subPick(1) : ""}</fieldset>`;
    };
    const when = m.starts_at ? new Date(m.starts_at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "Date not set";
    const promo = CSA.studio ? `<div class="card stack-s ms-promo"><span class="eyebrow">Match announcement</span>
      <p class="small">${esc(teams[0].short_name)} v ${esc(teams[1].short_name)} · ${esc(when)}${m.venue ? ` · ${esc(m.venue)}` : ""}</p>
      <button class="btn" data-act="ms-card">Make the match card</button>
      <small class="muted">The tournament's sponsors go along the bottom.</small></div>` : "";
    return head + `<section class="wrap stack">
      ${m.status === "abandoned" ? `<p class="break">This match was called off (${esc(m.result_text || "no result")}). Set a new date below to replay it, or start it now.</p>` : ""}
      ${m.status === "postponed" ? `<p class="break">Postponed${m.schedule_note ? `: ${esc(m.schedule_note)}` : ""}. Set the new date below, or start it now.</p>` : ""}
      ${promo}
      ${scheduleCard(f, m)}
      ${squad(0)}${squad(1)}
      <fieldset class="card stack-s"><legend class="eyebrow">Toss</legend>
        <div class="chips">${teams.map((t, i) => `<button class="chip ${f.toss === i ? "on" : ""}" data-act="ms-toss" data-i="${i}">${esc(t.name)}</button>`).join("")}</div>
        <div class="chips"><button class="chip ${f.decision === "bat" ? "on" : ""}" data-act="ms-dec" data-d="bat">Chose to bat</button><button class="chip ${f.decision === "bowl" ? "on" : ""}" data-act="ms-dec" data-d="bowl">Chose to bowl</button></div>
      </fieldset>
      ${ui.extrasRules.html(f.xr, "ms-xr")}
      ${status(f)}
      <button class="btn btn-primary btn-big" data-act="ms-start" ${f.busy ? "disabled" : ""}>${f.busy ? "Starting…" : "Start scoring"}</button>
      ${m.status === "abandoned" ? "" : f.callOff ? `<fieldset class="card stack-s"><legend class="eyebrow">Called off without a ball bowled</legend>
        <p class="small">Share the points?</p>
        <button class="btn btn-primary" data-act="ms-abandon" data-pts="split" ${f.busy ? "disabled" : ""}>Share the points (1 each)</button>
        <button class="btn" data-act="ms-abandon" data-pts="none" ${f.busy ? "disabled" : ""}>No points for either team</button></fieldset>`
        : `<button class="btn btn-ghost" data-act="ms-calloff" ${f.busy ? "disabled" : ""}>Called off without a ball bowled</button>`}</section>`;
  };

  // A match that hasn't started can move: a new date or ground (rain, ground, teams' request), or be
  // postponed with the date to come. Followers of the match, teams and tournament get an alert.
  const upcoming = (m) => m.status === "scheduled" || m.status === "postponed";
  const SCHED_WHY = ["Rain", "Wet ground", "Ground not available", "Teams' request", "Other"];
  const localIn = (iso) => { if (!iso) return ""; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const dayText = (iso) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

  function scheduleCard(f, m) {
    const sc = f.sched || (f.sched = { open: m.status !== "scheduled", at: localIn(m.starts_at), venue: m.venue || "", why: "Rain" });
    if (!sc.open) return `<button class="btn btn-ghost" data-act="ms-sched-open">Change date or ground, or postpone</button>`;
    return `<fieldset class="card stack-s"><legend class="eyebrow">${m.status === "abandoned" ? "Replay on a new date" : "Reschedule or postpone"}</legend>
      <label class="field"><span>New date and time</span><input type="datetime-local" id="ms-when" value="${esc(sc.at)}"></label>
      <label class="field"><span>Ground (optional)</span><input id="ms-venue" value="${esc(sc.venue)}" maxlength="80"></label>
      <span class="eyebrow">Why</span><div class="chips">${SCHED_WHY.map((w) => `<button class="chip ${sc.why === w ? "on" : ""}" data-act="ms-why" data-v="${w}">${esc(w)}</button>`).join("")}</div>
      ${sc.error ? `<p class="error small">${esc(sc.error)}</p>` : ""}
      <button class="btn btn-primary" data-act="ms-resched" ${sc.busy ? "disabled" : ""}>${sc.busy ? "Saving…" : m.status === "abandoned" ? "Replay on this date" : "Save new date"}</button>
      ${m.status === "scheduled" ? `<button class="btn" data-act="ms-postpone" ${sc.busy ? "disabled" : ""}>Postpone, new date later</button>` : ""}
      <small class="muted">Followers of the match, both teams and the tournament get an alert.</small></fieldset>`;
  }

  async function saveSchedule(postpone) {
    const f = L.forms.mstart, m = f.match, sc = f.sched;
    sc.at = (document.getElementById("ms-when") || {}).value || "";
    sc.venue = ((document.getElementById("ms-venue") || {}).value || "").trim();
    const at = sc.at ? new Date(sc.at) : null;
    if (!postpone && (!at || isNaN(at))) { sc.error = "Pick the new date and time."; return ui.render(); }
    if (postpone && !confirm("Postpone this match? It stays in the fixtures as Postponed until you set a new date.")) return;
    const teams = `${teamById(m.team1_id).short_name} v ${teamById(m.team2_id).short_name}`;
    const was = m.starts_at ? new Date(m.starts_at).toLocaleDateString([], { day: "numeric", month: "short" }) : "";
    const why = sc.why && sc.why !== "Other" ? sc.why.toLowerCase() : "";
    let upd, title, body;
    if (postpone) {
      upd = { status: "postponed", schedule_note: why ? `Postponed: ${why}` : "Postponed" };
      title = `${teams} postponed`; body = `${why ? `Because of ${why}. ` : ""}The new date will follow.`;
    } else {
      const replay = m.status === "abandoned";
      upd = { status: "scheduled", starts_at: at.toISOString(), venue: sc.venue || null,
        schedule_note: replay ? `Replay${why ? ` (${why})` : ""}` : was && m.starts_at !== at.toISOString() ? `Moved from ${was}${why ? ` (${why})` : ""}` : m.schedule_note || null };
      if (replay) Object.assign(upd, { result_text: null, winner_team_id: null, summary: null });
      title = replay ? `${teams} will be replayed` : `${teams}: new date`;
      body = `${dayText(upd.starts_at)}${upd.venue ? ` at ${upd.venue}` : ""}.${why ? ` Reason: ${why}.` : ""}`;
    }
    sc.busy = true; sc.error = ""; ui.render();
    let { error } = await sb.from("matches").update(upd).eq("id", m.id);
    // A database without update 0020 has no schedule_note or Postponed status yet.
    const old = error && /schedule_note|matches_status_check|violates check/i.test(error.message || "");
    if (old && !postpone) { delete upd.schedule_note; ({ error } = await sb.from("matches").update(upd).eq("id", m.id)); }
    sc.busy = false;
    if (error) { sc.error = old ? "Postponing needs database update 0020. Ask the app admin to run it." : errText(error); return ui.render(); }
    Object.assign(m, upd);
    sb.rpc("notify_followers", { m: m.id, ev: "schedule", title, body, key: `schedule:${Date.now()}` }).then(() => {}, () => {});
    ui.toast(postpone ? "Postponed. It shows in the fixtures until a new date is set." : "New date saved.");
    L.forms.mstart = null;
    openTour(L.tour.id, "matches");
  }

  async function startMatch() {
    const f = L.forms.mstart, m = f.match;
    const lineups = f.squads.map((sq, i) => sq.filter((_, j) => f.picked[i][j]));
    const teamName = (i) => teamById(i ? m.team2_id : m.team1_id).name;
    const bad = lineups.findIndex((x) => x.length < XI_MIN || x.length > XI_MAX);
    if (bad >= 0) {
      const n = lineups[bad].length, sq = f.squads[bad].length;
      if (sq < XI_MIN) { f.error = `${teamName(bad)} has only ${sq} player${sq === 1 ? "" : "s"} in the squad. Add at least ${XI_MIN - sq} more on the team page, then start the match.`; return ui.render(); }
      f.error = `${teamName(bad)} has ${n} in the playing XI. Pick ${XI_MIN} to ${XI_MAX} players${n > XI_MAX ? "; the rest can be 12th and 13th men" : ""}.`;
      return ui.render();
    }
    // 12th and 13th men: not in the XI, and not picked twice.
    const subs = f.squads.map((sq, i) => {
      const seen = new Set();
      return f.subs[i].filter((j) => j != null && !f.picked[i][j] && sq[j] && !seen.has(j) && seen.add(j)).map((j) => sq[j]);
    });
    const rules = Object.assign(rulesOf(L.tour.t), f.xr);
    ui.extrasRules.save(m.tournament_id, f.xr);
    const battingFirst = f.decision === "bat" ? f.toss : 1 - f.toss;
    const toss = { winner: f.toss, decision: f.decision };
    f.busy = true; f.error = ""; ui.render();
    const upd = {
      status: "live", rules, toss, batting_first: battingFirst, result_text: null, winner_team_id: null,
      lineups: { teams: [m.team1_id, m.team2_id].map((team_id, i) => ({ team_id, players: lineups[i].map((p) => p.id), subs: subs[i].map((p) => p.id) })) },
    };
    const { error } = await sb.from("matches").update(upd).eq("id", m.id);
    if (error) { f.busy = false; f.error = errText(error); return ui.render(); }
    Object.assign(m, upd);
    const rec = buildRec(m, lineups.map((x) => x.map((p) => p.full_name)), subs.map((x) => x.map((p) => p.full_name)));
    rec.synced = []; rec.cloudStatus = "live";
    S.save(rec);
    L.forms.mstart = null;
    ui.openMatch(rec);
  }

  // ---------- Syncing balls ----------
  // Every ball is saved on the phone first (store.js). Here the changed events are sent to
  // Supabase in the background; with no signal they wait and go when the phone is back online.

  const timers = {};
  const BADGES = { saving: "Saving…", saved: "Synced", offline: "Offline · will sync", signin: "Sign in to sync" };

  ui.matchBadge = (rec) => {
    if (!rec.match.cloud) return "";
    const t = rec.match.teams;
    const share = `<button class="icon-btn" data-act="share" data-kind="m" data-id="${rec.match.cloud.matchId}" data-title="${esc(`${t[0].name} v ${t[1].name}`)}" aria-label="Share live score">${SHARE_ICON}</button>`;
    if (rec.readOnly) return `${ui.followBtn ? ui.followBtn("match", rec.match.cloud.matchId) : ""}${share}`;
    const state = L.badge[rec.match.id] || (pending(rec) ? "saving" : "saved");
    return `<span class="sync sync-${state}" id="sync-badge">${BADGES[state]}</span>${share}`;
  };

  function setBadge(rec, state) {
    L.badge[rec.match.id] = state;
    const el = document.getElementById("sync-badge");
    if (el && ui.current() && ui.current().match.id === rec.match.id) { el.className = `sync sync-${state}`; el.textContent = BADGES[state]; }
  }

  const pending = (rec) => {
    const s = rec.synced || [];
    return s.length !== rec.events.length || rec.events.some((e, i) => s[i] !== JSON.stringify(e));
  };

  ui.changed = (rec) => {
    if (!rec.match.cloud || rec.readOnly) return;
    setBadge(rec, "saving");
    clearTimeout(timers[rec.match.id]);
    timers[rec.match.id] = setTimeout(() => syncRec(rec), 400);
  };

  // One sync at a time per match, so a slow sync of one match never holds up another.
  const busy = {};
  // A request that hangs on bad signal gives up after 20 s; the next sync tries again.
  const timeout = () => (window.AbortSignal && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined);
  // The database keeps an event's keys in its own order, so events are compared key by key.
  const canon = (v) => (v && typeof v === "object" ? Array.isArray(v) ? `[${v.map(canon)}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)}}` : JSON.stringify(v));
  const same = (a, b) => canon(a) === canon(b);
  const findMatch = (id) => L.tour && L.tour.matches && L.tour.matches.find((x) => x.id === id);

  async function syncRec(rec) {
    if (!L.user) return setBadge(rec, "signin");
    const key = rec.match.id;
    if (busy[key]) { clearTimeout(timers[key]); timers[key] = setTimeout(() => syncRec(rec), 600); return; }
    busy[key] = true;
    const ev = rec.events.slice();
    try {
      const s = L.noSyncRpc ? await syncOld(rec, ev) : await syncSafe(rec, ev);
      if (!s) return; // another phone's balls were loaded instead, or this sync goes again
      if (CSA.alerts) CSA.alerts.afterSync(rec, s);
      if (CSA.live) CSA.live.afterSync(rec, s, !L.noSyncRpc);
      rec.synced = ev.map((e) => JSON.stringify(e));
      const cur = S.get(rec.match.id);
      if (cur) { cur.synced = rec.synced; cur.syncVersion = rec.syncVersion; cur.cloudStatus = rec.cloudStatus; cur.cloudResult = rec.cloudResult; S.save(cur); }
      if (pending(rec)) ui.changed(rec); else setBadge(rec, "saved");
    } catch (e) {
      setBadge(rec, "offline");
    } finally {
      busy[key] = false;
    }
  }

  // The match columns a sync sets: the result (sent every time, since a fixed ball can change
  // the margin or the winner), the summary the points table and leaders read, and the live score.
  // A match called off (no result) is stored as abandoned: the table gives 1 point each.
  function statusOf(s) { return s.result ? (s.result.noResult ? "abandoned" : "done") : "live"; }

  function matchUpdate(rec, s, ev) {
    const upd = {
      status: statusOf(s),
      result_text: s.result ? s.result.text : null,
      winner_team_id: s.result && s.result.winner != null ? rec.match.cloud.teamIds[s.result.winner] : null,
    };
    if (s.result) upd.summary = CSA.stats.summarize(rec.match, s, rec.match.cloud.playerIds);
    if (CSA.commentary && !rec.noLive) upd.live = CSA.commentary.snapshot(rec.match, s, ev);
    return upd;
  }

  // Sends the whole sync to sync_match (migration 0017), which saves it all or nothing, and only
  // if no other phone saved balls for this match since this phone's last sync.
  async function syncSafe(rec, ev) {
    const id = rec.match.cloud.matchId, prev = rec.synced || [];
    const balls = [];
    ev.forEach((e, seq) => { if (prev[seq] !== JSON.stringify(e)) balls.push({ seq, event: e }); });
    const s = E.replay(rec.match, ev), upd = matchUpdate(rec, s, ev);
    const expected = rec.syncVersion == null ? null : rec.syncVersion;
    const { data, error } = await sb.rpc("sync_match", { m: id, expected, keep: ev.length, balls, upd }).abortSignal(timeout());
    if (error && (error.code === "PGRST202" || error.code === "42883")) { L.noSyncRpc = true; return syncOld(rec, ev); }
    if (error) throw error;
    if (!data.ok) return conflict(rec, ev);
    rec.syncVersion = data.version;
    rec.cloudStatus = upd.status; rec.cloudResult = upd.result_text;
    const m = findMatch(id);
    if (m) Object.assign(m, upd);
    return s;
  }

  // The match's balls as the server has them, with the version they belong to.
  async function serverEvents(id) {
    const { data, error } = await sb.from("matches").select("status, result_text, events_version, match_events(seq, event)").eq("id", id).single();
    if (error) throw error;
    const rows = (data.match_events || []).sort((a, b) => a.seq - b.seq);
    return { events: rows.map((r) => r.event), version: data.events_version, status: data.status, result: data.result_text || null };
  }

  // Someone saved balls for this match since this phone's last sync. If that was this phone
  // (its answer got lost on bad signal), carry on from there. Otherwise another phone is
  // scoring: its balls win and this phone shows them.
  async function conflict(rec, ev) {
    const srv = await serverEvents(rec.match.cloud.matchId);
    const ours = srv.events.length >= (rec.synced || []).length && srv.events.length <= ev.length && srv.events.every((e, i) => same(e, ev[i]));
    rec.syncVersion = srv.version;
    rec.cloudStatus = srv.status; rec.cloudResult = srv.result;
    if (!ours) {
      rec.events = srv.events;
      rec.synced = srv.events.map((e) => JSON.stringify(e));
      S.save(rec);
      ui.toast("Another phone is scoring this match. Showing its latest balls.");
      if (ui.current() && ui.current().match.id === rec.match.id) ui.render();
      setBadge(rec, "saved");
      return null;
    }
    rec.synced = ev.slice(0, srv.events.length).map((e) => JSON.stringify(e));
    S.save(Object.assign(S.get(rec.match.id) || rec, { synced: rec.synced, syncVersion: rec.syncVersion }));
    ui.changed(rec);
    return null;
  }

  // For a database without migration 0017: the balls and the match are saved one request at a time.
  async function syncOld(rec, ev) {
    const id = rec.match.cloud.matchId, prev = rec.synced || [];
    if (prev.length > ev.length) {
      const { error } = await sb.from("match_events").delete().eq("match_id", id).gte("seq", ev.length);
      if (error) throw error;
    }
    const rows = [];
    ev.forEach((e, seq) => { if (prev[seq] !== JSON.stringify(e)) rows.push({ match_id: id, seq, event: e }); });
    if (rows.length) {
      const { error } = await sb.from("match_events").upsert(rows, { onConflict: "match_id,seq" });
      if (error) throw error;
    }
    const s = E.replay(rec.match, ev), status = statusOf(s);
    const statusChanged = status !== rec.cloudStatus;
    const resultText = s.result ? s.result.text : null;
    if (statusChanged || (s.result && resultText !== rec.cloudResult)) {
      const upd = { status, result_text: resultText, winner_team_id: s.result && s.result.winner != null ? rec.match.cloud.teamIds[s.result.winner] : null };
      const { error } = await sb.from("matches").update(upd).eq("id", id);
      if (error) throw error;
      rec.cloudStatus = status; rec.cloudResult = resultText;
      const m = findMatch(id);
      if (m) Object.assign(m, upd);
    }
    // The points table and leaders read this summary. It goes separately so that a database
    // without the summary column (migration 0002 not run yet) still syncs every ball.
    if (s.result && (statusChanged || rows.length || prev.length > ev.length)) {
      const summary = CSA.stats.summarize(rec.match, s, rec.match.cloud.playerIds);
      const { error } = await sb.from("matches").update({ summary }).eq("id", id);
      if (error) console.warn("Match summary not saved:", error.message);
      const m = findMatch(id);
      if (m && !error) m.summary = summary;
    }
    return s;
  }

  function syncPending() {
    for (const r of S.list()) if (r.match.cloud && !r.readOnly && pending(r)) syncRec(r);
  }
  window.addEventListener("online", syncPending);

  // A fan watching a live match checks for new balls every 10 seconds while the screen is open
  // (live.js only downloads the balls when the match's live score has changed).
  async function refreshWatched(quiet) {
    const rec = ui.current();
    if (!rec || !rec.match.cloud || !rec.readOnly) return;
    let changed;
    try { changed = await CSA.live.refresh(rec); } catch (e) { if (!quiet) ui.toast(errText(e)); return; }
    if (ui.current() !== rec) return;
    if (changed && onScreen("score", "card")) ui.render();
    else if (!quiet) ui.toast("Up to date");
  }
  setInterval(() => {
    const rec = ui.current();
    if (document.visibilityState === "visible" && rec && rec.readOnly && rec.cloudStatus === "live" && onScreen("score", "card")) refreshWatched(true);
  }, 10000);

  // Opens a shared link once the sign-in state is known (so scorers get the pad, fans the score).
  async function openLink() {
    if (location.hash === "#/alerts") { history.replaceState(null, "", location.pathname + location.search); return ui.actions.alerts && ui.actions.alerts(); }
    const at = /^#\/@([a-z0-9_]{3,24})$/i.exec(location.hash);
    if (at) {
      history.replaceState(null, "", location.pathname + location.search);
      const { data } = await sb.from("tournaments").select("id").eq("handle", at[1].toLowerCase()).maybeSingle();
      return data ? openTour(data.id) : ui.toast(`No tournament called @${at[1]}`);
    }
    const hit = /^#\/(t|m)\/([0-9a-f-]{36})$/i.exec(location.hash);
    if (!hit) return;
    history.replaceState(null, "", location.pathname + location.search);
    if (hit[1] === "t") return openTour(hit[2]);
    const { data, error } = await sb.from("matches").select("tournament_id").eq("id", hit[2]).single();
    if (error) return ui.toast("That match link doesn't work any more.");
    await openTour(data.tournament_id, "matches");
    await openMatch(hit[2]);
  }

  // ---------- Handing scoring to a teammate ----------
  // The scorer shares a one-time link (…/#/takeover/<code>). Whoever opens it, signed in,
  // becomes a scorer for this match only and carries on from the last synced ball.

  ui.cloudHandover = async (rec) => {
    if (!L.user) return ui.toast("Sign in to hand over this match.");
    if (pending(rec)) { ui.toast("Saving the last balls first…"); await syncRec(rec); if (pending(rec)) return ui.toast("No signal yet. Hand over once the balls are synced."); }
    const { data, error } = await sb.rpc("make_handover", { m: rec.match.cloud.matchId });
    if (error) return ui.toast(/function|schema/.test(error.message) ? "Handing over needs a database update first." : error.message);
    const t = rec.match.teams, url = `${location.origin}${location.pathname}#/takeover/${data}`;
    let sent = true;
    try {
      if (navigator.share) await navigator.share({ title: "Take over scoring", text: `Take over scoring ${t[0].name} v ${t[1].name}. Open this link (works once):`, url });
      else { await navigator.clipboard.writeText(url); ui.toast("Link copied. Paste it in WhatsApp."); }
    } catch (e) { if (e && e.name === "AbortError") sent = false; else window.prompt("Copy this link", url); }
    if (!sent || !confirm("Sent? This phone stops scoring and just follows the match. You can take it back later.")) return;
    rec.handedOver = true; rec.readOnly = true;
    S.save(rec);
    ui.render();
  };

  // ---------- Change log ----------
  // The database keeps every change to a saved ball (event_edits). Shown under the scorecard.

  const changeLogs = {};
  function describeEvent(e) {
    if (!e || e.t === "void") return "removed";
    if (e.t === "dismiss") return (E.WICKET_KINDS[e.kind] || e.kind).toLowerCase() + (e.kind === "runout" ? " before the ball" : "");
    if (e.t === "penalty") return `${e.runs || 5} penalty runs to the ${e.to === "bowl" ? "fielding" : "batting"} side`;
    if (e.t === "bowler" && e.mid) return "bowler changed mid-over";
    if (e.t !== "ball") return { openers: "openers chosen", bowler: "bowler change", batter: "new batter", swap: "strike swapped", retire: "retired hurt", end: "innings ended" }[e.t] || e.t;
    const r = e.runs || 0, x = { wd: "wide", nb: "no ball", b: "byes", lb: "leg byes" }[e.extra];
    let t = x ? `${x}${r ? ` +${r}` : ""}` : `${r} run${r === 1 ? "" : "s"}`;
    if (e.extra === "nb" && (e.bye === "b" || e.bye === "lb") && r) t = `no ball + ${r} ${e.bye === "b" ? "bye" : "leg bye"}${r === 1 ? "" : "s"}`;
    if (e.wicket && e.wicket.kind !== "retired") t += `, ${E.WICKET_KINDS[e.wicket.kind].toLowerCase()}`;
    return t;
  }

  ui.cardExtra = (rec) => {
    if (!rec.match.cloud || rec.readOnly) return "";
    const log = changeLogs[rec.match.id];
    if (!log) return `<button class="btn btn-ghost" data-act="show-log">Show change log</button>`;
    if (log.loading) return `<p class="muted">Loading changes…</p>`;
    if (log.error) return `<p class="error">${esc(log.error)}</p>`;
    if (!log.rows.length) return `<h2 class="eyebrow">Change log</h2><p class="muted">No saved ball has been changed.</p>`;
    return `<h2 class="eyebrow">Change log</h2><ol class="people">${log.rows.map((r) => `<li class="person"><span class="t-text">
      <b>Entry ${r.seq + 1}: ${esc(describeEvent(r.old_event))} → ${esc(describeEvent(r.new_event))}</b>
      <small>${esc(log.names[r.edited_by] || "Someone")} · ${new Date(r.edited_at).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</small></span></li>`).join("")}</ol>`;
  };

  async function loadLog(rec) {
    const id = rec.match.id, log = changeLogs[id] = { loading: true };
    ui.render();
    const { data, error } = await sb.from("event_edits").select("*").eq("match_id", rec.match.cloud.matchId).order("edited_at", { ascending: false }).limit(100);
    if (error) { log.loading = false; log.error = errText(error); return ui.render(); }
    const ids = [...new Set(data.map((r) => r.edited_by).filter(Boolean))];
    const people = ids.length ? await sb.from("profiles").select("id, display_name").in("id", ids) : { data: [] };
    log.names = Object.fromEntries((people.data || []).map((p) => [p.id, p.display_name]));
    // Undo while scoring also shows up as a removal; keep only changes to balls, which is what people look for.
    log.rows = data.filter((r) => (r.old_event && r.old_event.t === "ball") || (r.new_event && r.new_event.t === "ball"));
    log.loading = false;
    ui.render();
  }

  // ---------- Actions and inputs ----------

  Object.assign(ui.actions, {
    account() { ui.go("account"); },
    "auth-mode"(d) { const f = form("account"); f.mode = d.m; f.error = ""; f.note = ""; f.suggest = ""; f.unconfirmed = false; ui.render(); },
    "auth-resend": resendConfirm,
    "auth-suggest"() { const f = form("account"); f.email = f.suggest; f.suggest = ""; f.error = ""; ui.render(); },
    "auth-back"() { const f = form("account"); if (f.mode === "forgot" || f.mode === "check") { f.mode = "in"; f.error = ""; f.note = ""; ui.render(); } else ui.actions.home(); },
    "newpass-open"() { L.forms.newpass = { open: true }; ui.render(); },
    "newpass-cancel"() { L.forms.newpass = {}; ui.render(); },
    async "sign-out"() { await sb.auth.signOut(); ui.toast("Signed out"); ui.go("home"); },
    "tnew-fmt"(d) { const f = form("tnew"); f.fmt = d.v; f.go = d.v === "groups" ? 2 : 4; ui.render(); },
    "tnew-go"(d) { form("tnew").go = +d.n; ui.render(); },
    "tnew-kind"(d) { form("tnew").kind = d.k; ui.render(); },
    "tnew-overs"(d) { const f = form("tnew"); f.custom = false; f.overs = +d.n; f.maxBowler = Math.ceil(f.overs / 5); ui.render(); },
    "tnew-custom"() { form("tnew").custom = true; ui.render(); },
    "tnew-save": saveTournament,
    "t-new"() { L.forms.tnew = null; if (needUser()) ui.go("tnew"); },
    "t-edit"() {
      const t = L.tour.t, preset = ui.PRESETS.some(([, n]) => n === t.overs_per_side);
      L.forms.tnew = { editId: t.id, kind: t.kind, name: t.name, short: t.short_name || "", c1: t.primary_color || "#0F7A45", c2: t.secondary_color || "#0E1A14", colorsEdited: true,
        logoUrl: t.logo_path ? publicUrl("logos", t.logo_path) : "", overs: t.overs_per_side, custom: !preset, maxBowler: t.max_overs_per_bowler || Math.ceil(t.overs_per_side / 5),
        handle: t.handle || "", open: t.open_to_requests !== false, fmt: fmtOf(t).type || "groups", go: fmtOf(t).go || 2,
        sponsors: sponsorsOf(t).map((sp) => ({ name: sp.name || "", path: sp.logo_path || "", url: sp.logo_path ? publicUrl("logos", sp.logo_path) : "", title: !!sp.title })) };
      L.forms.tnew.hasSponsors = L.forms.tnew.sponsors.length > 0;
      ui.go("tnew");
    },
    async "feed-open"(d) { await openTour(d.t, "matches"); await openMatch(d.id); },
    "acct-del-open"() { form("delacct").open = true; ui.render(); },
    "acct-del-cancel"() { L.forms.delacct = {}; ui.render(); },
    async "acct-del"() {
      const f = form("delacct");
      if ((f.text || "").trim().toUpperCase() !== "DELETE") { f.error = "Type DELETE to confirm."; return ui.render(); }
      f.busy = true; f.error = ""; ui.render();
      const { error } = await sb.rpc("delete_my_account");
      f.busy = false;
      if (error) { f.error = errText(error); return ui.render(); }
      L.forms.delacct = {};
      await sb.auth.signOut();
      ui.toast("Your account was deleted.");
      ui.actions.home();
    },
    async "auth-google"() {
      const { error } = await sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + location.pathname } });
      if (error) ui.toast(errText(error));
    },
    "stat-kind"(d) { L.tour.statKind = d.k; ui.render(); },
    "tnew-sponsor"(d) { form("tnew").hasSponsors = d.v === "1"; ui.render(); },
    "tnew-sponsor-remove"(d) { form("tnew").sponsors.splice(+d.i, 1); ui.render(); },
    // One title sponsor at most: picking one clears the rest; tapping it again makes it a co-sponsor.
    "tnew-sponsor-title"(d) { const sps = form("tnew").sponsors || [], on = !(sps[+d.i] && sps[+d.i].title); sps.forEach((sp, i) => { sp.title = on && i === +d.i; }); ui.render(); },
    "tnew-open"(d) { form("tnew").open = d.v === "1"; ui.render(); },
    "t-open"(d) { openTour(d.id); },
    async "req-answer"(d) {
      const { error } = await sb.rpc("answer_join_request", { req: d.id, accept: d.ok === "1" });
      if (error) return ui.toast(errText(error));
      ui.toast(d.ok === "1" ? "Team added to the tournament" : "Request declined");
      L.tour.requests = undefined;
      openTour(L.tour.id, "teams");
    },
    async "t-invite"() {
      const { data, error } = await sb.rpc("tournament_invite_code", { t: L.tour.id, fresh: false });
      if (error) return ui.toast(/function|schema/.test(error.message) ? "Invite links need a database update first." : errText(error));
      const t = L.tour.t, url = `${location.origin}${location.pathname}#/tjoin/${data}`;
      shareLink(`Join ${t.name}`, `Add your team to ${t.name}:`, url, "Invite link copied. Send it to the captains.");
    },
    "show-log"() { const rec = ui.current(); if (rec) loadLog(rec); },
    "person-role"(d) { form("people").role = d.r; ui.render(); },
    "person-add": addPerson,
    async "person-remove"(d) {
      if (!confirm(`Remove this ${ROLE_TEXT[d.r].toLowerCase()} from the tournament?`)) return;
      const { error } = await sb.from("tournament_members").delete().eq("tournament_id", L.tour.id).eq("user_id", d.u).eq("role", d.r);
      if (error) return ui.toast(errText(error));
      loadPeople();
    },
    "tour-tab"(d) { L.tour.tab = d.t; ui.go("tour", { id: L.tour.id, tab: d.t }); },
    "team-new"() { L.forms.teamnew = { tourId: L.tour.id }; ui.go("teamnew"); },
    "reg-set"(d) { setRegistration(d.v); },
    "t-groups": openGroups,
    "grp-n"(d) { const f = form("groups"); f.n = +d.n; f.error = ""; if (f.mode === "draw") f.pick = drawGroups(L.tour.teams, f.n), f.drawn = true; ui.render(); },
    "grp-mode"(d) { const f = form("groups"); f.mode = d.m; f.error = ""; ui.render(); },
    "grp-draw"() { const f = form("groups"); f.pick = drawGroups(L.tour.teams, f.n); f.drawn = true; f.error = ""; ui.render(); },
    "grp-put"(d) { const f = form("groups"); f.pick = Object.assign({}, f.pick, { [d.id]: d.g }); f.error = ""; ui.render(); },
    "grp-save"() { saveGroups(false); },
    "grp-go"(d) { form("groups").go = +d.k; ui.render(); },
    "grp-pair"(d) { form("groups").pairing = d.v; ui.render(); },
    "grp-clear"() { if (confirm("Take every team out of its group?")) saveGroups(true); },
    "team-save": saveTeam,
    "match-new"() { L.forms.matchnew = null; ui.go("matchnew"); },
    "match-save": saveMatch,
    "m-open"(d) { openMatch(d.id); },
    "ms-toss"(d) { L.forms.mstart.toss = +d.i; ui.render(); },
    "ms-dec"(d) { L.forms.mstart.decision = d.d; ui.render(); },
    "ms-start": startMatch,
    "ms-card"() { const f = L.forms.mstart; if (f && CSA.studio) CSA.studio.openVersus(f.match.id, () => { L.forms.mstart && ui.go("mstart"); }); },
    "fx-open": openFixtures,
    "nr-open": openNextRound,
    "nr-k"(d) { const f = form("nr"); f.k = +d.k; L.tour.koQ = f.k; f.pairs = nrPairs(L.tour, f.k, f.pairing); ui.render(); },
    "nr-pair"(d) { const f = form("nr"); f.pairing = d.v; f.pairs = nrPairs(L.tour, f.k, f.pairing); ui.render(); },
    "nr-save": saveNextRound,
    "nr-redraw"() { openNextRound(); },
    "nr-round": saveRound,
    "fx-set"(d) { const f = form("fx"); f[d.k] = d.v; f.error = ""; ui.render(); },
    "fx-save": saveFixtures,
    "ms-xr"(d) { ui.extrasRules.pick(L.forms.mstart.xr, d); ui.render(); },
    "ms-sched-open"() { const f = L.forms.mstart; f.sched.open = true; ui.render(); },
    "ms-why"(d) { const sc = L.forms.mstart.sched; sc.at = (document.getElementById("ms-when") || {}).value || sc.at; sc.venue = (document.getElementById("ms-venue") || {}).value ?? sc.venue; sc.why = d.v; ui.render(); },
    "ms-resched"() { return saveSchedule(false); },
    "ms-postpone"() { return saveSchedule(true); },
    "ms-calloff"() { L.forms.mstart.callOff = true; ui.render(); },
    async "ms-abandon"(d) {
      const f = L.forms.mstart, m = f.match, none = d.pts === "none";
      f.busy = true; ui.render();
      // summary.points "none" tells the table to give 0 points each instead of 1.
      const upd = { status: "abandoned", result_text: `Match abandoned without a ball bowled${none ? " (no points)" : ""}`, winner_team_id: null,
        summary: none ? { v: 1, points: "none", maxBalls: 0, bpo: 6, innings: [], bat: [], bowl: [] } : null };
      const { error } = await sb.from("matches").update(upd).eq("id", m.id);
      f.busy = false;
      if (error) { f.error = errText(error); return ui.render(); }
      Object.assign(m, upd);
      L.forms.mstart = null;
      openTour(L.tour.id, "matches");
    },
    "match-back"() {
      const rec = ui.current();
      if (rec && rec.match.cloud) openTour(rec.match.cloud.tournamentId, "matches");
      else ui.actions.home();
    },
    "refresh-match"() { refreshWatched(false); },
    async "resume-cloud"() {
      const rec = ui.current();
      if (!rec || !confirm("Score on this phone again? Only do this if the other phone has stopped.")) return;
      rec.handedOver = false;
      L.tour = null;
      await openTour(rec.match.cloud.tournamentId, "matches");
      const m = L.tour.matches.find((x) => x.id === rec.match.cloud.matchId);
      const cur = S.get(rec.match.id);
      if (cur) { cur.handedOver = false; S.save(cur); }
      if (m) watchMatch(m, true);
    },
    async share(d) {
      const url = shareUrl(d.kind, d.id), title = d.title || "Live score";
      try {
        if (navigator.share) return await navigator.share({ title, text: d.kind === "m" ? `${title}: live score` : title, url });
        await navigator.clipboard.writeText(url);
        ui.toast("Link copied. Paste it in WhatsApp or Messenger.");
      } catch (e) {
        if (e && e.name === "AbortError") return;
        window.prompt("Copy this link", url);
      }
    },
  });

  // Form fields write straight into their form's state, so re-rendering never loses typing.
  document.addEventListener("input", (ev) => {
    if (ev.target.dataset.sponsorName) { const sp = (form("tnew").sponsors || [])[+ev.target.dataset.sponsorName]; if (sp) sp.name = ev.target.value; return; }
    const key = ev.target.dataset.f;
    if (!key) return;
    const [name, prop] = key.split(".");
    form(name)[prop] = ev.target.value;
    if (ev.target.dataset.color) form(name).colorsEdited = true;
    if (prop === "players") {
      const c = document.querySelector("[data-count]");
      if (c) c.textContent = `${ev.target.value.split("\n").filter((x) => x.trim()).length} players`;
    }
  });
  document.addEventListener("change", (ev) => {
    const t = ev.target;
    if (t.dataset.logo) pickLogo(t, form(t.dataset.logo), t.dataset.logo);
    if (t.dataset.sponsor && t.files && t.files[0]) {
      shrink(t.files[0], 512).then((out) => { const f = form("tnew"); const sps = f.sponsors || []; f.sponsors = sps.concat({ name: "", blob: out.blob, url: out.url, title: !sps.length }).slice(0, 5); ui.render(); })
        .catch(() => ui.toast("That file couldn't be read as an image."));
    }
    if (t.dataset.csv && t.files && t.files[0]) {
      t.files[0].text().then((txt) => {
        const f = form(t.dataset.csv), n = parsePlayers(txt).length;
        f.players = ((f.players || "").trim() ? f.players.trim() + "\n" : "") + txt.trim();
        ui.toast(`${n} player${n === 1 ? "" : "s"} read from the file`);
        ui.render();
      });
    }
    if (t.dataset.withme) form("teamnew").withMe = t.checked;
    if (t.dataset.nr && L.forms.nr) { const [i, j] = t.dataset.nr.split("-").map(Number); L.forms.nr.pairs[i][j] = t.value; ui.render(); }
    if (t.dataset.pick && L.forms.mstart) {
      const [i, j] = t.dataset.pick.split("-").map(Number);
      const f = L.forms.mstart;
      if (t.checked && f.picked[i].filter(Boolean).length >= XI_MAX) { t.checked = false; return ui.toast(`Only ${XI_MAX} can play. Untick someone first.`); }
      f.picked[i][j] = t.checked;
      // A "pick 9 to 11" warning from an earlier try goes once the XI changes.
      if (/playing XI/.test(f.error || "")) f.error = "";
      // Someone moved into the XI can't also be the 12th or 13th man.
      if (t.checked) f.subs[i] = f.subs[i].map((k) => (k === j ? null : k));
      ui.render();
    }
    if (t.dataset.sub && L.forms.mstart) {
      const [i, k] = t.dataset.sub.split("-").map(Number), subs = L.forms.mstart.subs[i];
      subs[k] = t.value === "" ? null : +t.value;
      if (subs[k] != null && subs[1 - k] === subs[k]) subs[1 - k] = null;
      ui.render();
    }
  });
  document.addEventListener("submit", (ev) => {
    if (ev.target.dataset.form === "auth") { ev.preventDefault(); submitAuth(); }
    if (ev.target.dataset.form === "forgot") { ev.preventDefault(); submitForgot(); }
    if (ev.target.dataset.form === "newpass") { ev.preventDefault(); submitNewPass(); }
  });

  // Shared with squad.js (team and player pages).
  CSA.league = { canCards, sb, L, form, field, status, bar, badge, publicUrl, sponsorsOf, errText, shrink, upload, logoPicker, colorPair,
    openTour, isOrganiser, teamById, rerender, onScreen, needUser, parsePlayers, addPlayers, shareUrl, SHARE_ICON, EDIT_ICON,
    openMatch, regClosed, groupField, fmtOf, feedHtml, loadFeed, loadMine, loadMe, loadMyTeams, deleteBox, shareLink, TEAM_COLS };

  ui.render();
})();
