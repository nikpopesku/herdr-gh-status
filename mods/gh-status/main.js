import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, window, checking, spaces, props as getProps } from "herdr";
import { buildQuery, parse, parseRuns, runsPaths, mergeRuns, pickRuns, isRateLimit, activeRepos, shownMachine, describeError } from "./query.js";

const MIN = 5, BUSY = 10, IDLE = 30, MAX = 900, RATE_MIN = 180; // seconds
const RUNS_BUSY = 60, RUNS_IDLE = 300; // Actions REST endpoint: gentler
const short = (repo) => repo.split("/")[1];
const ago = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

export default class GhStatus extends View {
  init(_props, cx) {
    const props = getProps() ?? {}; // props come from the layout block via props(), not the init argument
    this.fixed = Number(props?.poll_seconds) > 0 ? Math.max(MIN, Number(props.poll_seconds)) : 0; // 0 = adaptive
    this.extra = Array.isArray(props?.repos) ? props.repos : [];
    try { this.hidden = new Set(JSON.parse(localStorage.getItem("gh-status.hidden") ?? "[]")); } catch { this.hidden = new Set(); }
    this.open = new Set(); this.lastManual = 0; this.ticks = 0;
    this.byMachine = new Map(); this.machine = undefined; this.follow();
    if (checking()) return; // `herdr-app check` must not call GitHub
    cx.timer.every(5000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  // Each machine has its own gh login, so each gets its own data, timers and errors.
  newState() {
    return { data: null, error: null, okAt: 0, delay: this.fixed || IDLE, nextAt: 0, retry: 0, sig: "", busy: false, wasBusy: false,
      runs: null, runsError: null, runsAt: 0, runsNext: 0, runsBusy: false, runsDelay: RUNS_IDLE };
  }

  /** Switches to the shown space's machine; true when it changed. */
  follow() {
    const machine = shownMachine(spaces());
    if (machine === this.machine) return false;
    const key = machine ?? "";
    if (!this.byMachine.has(key)) this.byMachine.set(key, this.newState());
    this.machine = machine; this.s = this.byMachine.get(key);
    return true;
  }

  /** Runs gh on the shown machine; rejects with `rejected` when it could not start there. */
  async gh(args, machine) {
    let r;
    try { r = await exec("gh", args, { on: machine, timeout: 20000 }); }
    catch (e) { throw Object.assign(new Error(String(e?.message || e)), { rejected: true }); }
    if (r.code !== 0) {
      const partial = this.partialGraphql(r.stdout); // gh exits 1 when only part of a query failed
      if (partial) return partial;
      throw Object.assign(new Error((r.stderr || r.stdout).trim()), { limited: isRateLimit(r.stderr + r.stdout), status: /HTTP (\d{3})/.exec(r.stderr)?.[1] });
    }
    return JSON.parse(r.stdout);
  }

  partialGraphql(stdout) {
    try { const json = JSON.parse(stdout); return json?.data ? json : null; } catch { return null; }
  }

  tick(cx) {
    this.ticks++;
    const switched = this.follow(), s = this.s, shown = window()?.visible !== false;
    const due = shown && !s.busy && Date.now() >= s.nextAt;
    const runsDue = shown && !this.hidden.has("actions") && !s.runsBusy && Date.now() >= s.runsNext && s.data;
    if (runsDue) this.refreshRuns(cx);
    if (due) this.refresh(cx);
    if (switched || (!due && this.ticks % 3 === 0)) cx.notify(); // keep "updated Ns ago" fresh, cheaply
  }

  refresh(cx, manual = false) {
    const s = this.s, machine = this.machine;
    if (s.busy) return;
    s.busy = true; if (manual) cx.notify(); // routine polls redraw only if something changed
    const hadError = s.error;
    cx.spawn(async (cx) => {
      let wait = s.delay, changed = false;
      try {
        const mine = new Set(s.data?.mine ?? []); // my repos come with the viewer query; alias only the others
        const repos = [...new Set([...(s.data?.prs ?? []).map((p) => p.repo), ...this.extra])].filter((r) => !mine.has(r));
        const json = await this.gh(["api", "graphql", "-f", `query=${buildQuery(repos)}`], machine);
        if (json.errors?.length && !json.data) throw Object.assign(new Error(json.errors[0].message), { limited: isRateLimit(json.errors[0].message) });
        const next = parse(json.data, json.errors), sig = JSON.stringify([next.prs, next.branches]);
        if (sig !== s.sig) { s.sig = sig; changed = true; }
        s.data = next; s.okAt = Date.now(); s.error = null;
        const busy = [...next.prs, ...next.branches].some((i) => i.runs.some((r) => r.state === "running"));
        s.delay = this.fixed || (busy ? BUSY : IDLE); wait = s.delay;
        if (busy && !s.wasBusy) s.runsNext = 0; // a check just started: look at Actions now, not in 5 minutes
        s.wasBusy = busy;
        if (next.rate?.remaining === 0) wait = Math.max(wait, (Date.parse(next.rate.resetAt) - Date.now()) / 1000);
      } catch (e) {
        s.error = describeError(e.message || e, { machine, rejected: e.rejected, limited: e.limited });
        s.delay = Math.min(MAX, Math.max(s.delay, MIN) * 2);
        wait = e.limited ? Math.max(RATE_MIN, s.delay) : s.delay;
      }
      s.nextAt = Date.now() + wait * 1000; s.retry = wait;
      s.busy = false;
      if (s === this.s && (changed || manual || hadError !== s.error)) cx.notify();
    });
  }

  repoList(s = this.s) { return activeRepos(s.data, this.extra); }

  /** ⟳ also refetches Actions, unless that section is hidden or already loading. */
  refreshActions(cx) {
    if (this.hidden.has("actions") || this.s.runsBusy || !this.s.data) { this.s.runsNext = 0; return; }
    this.refreshRuns(cx);
  }

  refreshRuns(cx) {
    const s = this.s, machine = this.machine;
    s.runsBusy = true;
    cx.spawn(async (cx) => {
      let wait = RUNS_IDLE;
      try {
        const all = [];
        for (const repo of this.repoList(s)) all.push(...await this.repoRuns(s, repo, machine)); // one at a time, never in parallel
        s.runs = pickRuns(all); s.runsError = null; s.runsAt = Date.now();
        s.runsDelay = s.runs.some((r) => r.state === "running") ? RUNS_BUSY : RUNS_IDLE; wait = s.runsDelay;
      } catch (e) {
        s.runsError = e.limited ? "rate limited" : describeError(e.message || e, { machine, rejected: e.rejected }).slice(0, 80);
        s.runsDelay = Math.min(MAX, s.runsDelay * 2); wait = e.limited ? Math.max(RATE_MIN, s.runsDelay) : s.runsDelay;
      }
      s.runsNext = Date.now() + wait * 1000; s.runsBusy = false;
      if (s === this.s) cx.notify();
    });
  }

  /** One repo's runs; a repo this login can't read is skipped, not fatal for the others. */
  async repoRuns(s, repo, machine) {
    try {
      const lists = [], branches = (s.data?.prs ?? []).filter((p) => p.repo === repo).map((p) => p.branch);
      for (const path of runsPaths(repo, s.data?.login, branches)) { // GitHub filters: my runs, then my PRs' branches
        lists.push(parseRuns(repo, await this.gh(["api", path], machine)));
      }
      const runs = mergeRuns(lists);
      for (const run of runs.filter((x) => x.state === "running").slice(0, 3)) await this.jobProgress(repo, run, machine);
      return runs;
    } catch (e) {
      if (!e.limited && (e.status === "404" || e.status === "403")) return [];
      throw e;
    }
  }

  async jobProgress(repo, run, machine) {
    try {
      const jobs = (await this.gh(["api", `repos/${repo}/actions/runs/${run.id}/jobs?per_page=50`], machine)).jobs ?? [];
      run.total = jobs.length; run.done = jobs.filter((x) => x.status === "completed").length;
    } catch {} // progress is optional; the run row still shows
  }

  toggle(name, cx) {
    this.hidden.has(name) ? this.hidden.delete(name) : this.hidden.add(name);
    try { localStorage.setItem("gh-status.hidden", JSON.stringify([...this.hidden])); } catch {}
    if (name === "actions" && !this.hidden.has(name)) this.s.runsNext = 0; // fetch when shown again
    cx.notify();
  }

  openUrl(url, cx) { if (url) cx.spawn(async () => { await exec("xdg-open", [url]); }); }

  color(t, state) { return state === "failed" ? t.ansi1 : state === "passed" ? t.ansi2 : state === "running" ? t.working : t.dim; }

  icon(t, state, size = 12) {
    if (state === "running") return svg("mods/gh-status/spinner.svg").size(size).text_color(t.working).spin(900);
    const glyph = state === "passed" ? "✓" : state === "failed" ? "✕" : "–";
    return div().w(size).flex_none().text_size(size).text_color(this.color(t, state)).child(glyph);
  }

  summaryState(item) {
    if (item.runs.some((r) => r.state === "running")) return "running";
    if (item.runs.some((r) => r.state === "failed")) return "failed";
    return item.total ? "passed" : "neutral";
  }

  reviewLabel(p) {
    return p.review === "APPROVED" ? "approved" : p.review === "CHANGES_REQUESTED" ? "changes requested" : p.review === "REVIEW_REQUIRED" ? "review required" : "no review";
  }

  header(t) {
    const s = this.s;
    const status = s.error ? `${s.error}${s.retry ? ` · retry ${ago(s.retry * 1000)}` : ""}`
      : s.okAt ? `updated ${ago(Date.now() - s.okAt)} ago` : "loading…";
    const who = [s.data?.login, this.machine].filter(Boolean).join(" · ");
    return h_flex().h(36).px(12).gap(8).items_center().flex_none().border_b(1).border_color(t.border)
      .child(div().font_semibold().child("GitHub"))
      .children(who ? [div().flex_none().text_size(11).text_color(t.muted).child(who)] : [])
      .child(div().flex_1().truncate().text_size(11).text_color(s.error ? t.ansi1 : t.dim).child(status))
      .child(s.busy ? svg("mods/gh-status/spinner.svg").size(13).text_color(t.dim).spin(900)
        : div().id("gh-refresh").px(6).text_color(t.muted).hover((st) => st.bg(t.hover)).rounded(5)
          .on_click((_e, cx) => { if (Date.now() - this.lastManual > 15000) { this.lastManual = Date.now(); this.refresh(cx, true); this.refreshActions(cx); } }).child("⟳"));
  }

  section(t, key, title, count) {
    return h_flex().id(`sec-${key}`).px(12).pt(10).pb(4).gap(6).text_size(10.5).font_semibold().text_color(t.dim)
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.toggle(key, cx))
      .child(this.hidden.has(key) ? "▸" : "▾").child(title.toUpperCase()).child(String(count));
  }

  runItem(t, r) {
    const info = r.state === "running" && r.total ? `${r.done}/${r.total}` : ago(Date.now() - r.at);
    return h_flex().id(`run-${r.repo}-${r.id}`).px(12).py(4).gap(8).items_center().text_size(12).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.openUrl(r.url, cx))
      .child(this.icon(t, r.state, 12))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().child(r.name))
        .child(div().text_size(11).text_color(t.dim).truncate().child(`${short(r.repo)} · ${r.branch}${r.event && r.event !== "push" ? ` · ${r.event.replace(/_/g, " ")}` : ""}`)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(info));
  }

  runRows(t, item, id) {
    return item.runs.map((r, i) => v_flex().child(
      h_flex().id(`${id}-run-${i}`).pl(30).pr(12).py(2).gap(6).items_center().text_size(11.5).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.openUrl(r.url, cx))
        .child(this.icon(t, r.state, 11))
        .child(div().flex_1().truncate().text_color(t.muted).child(r.name))
        .child(div().text_color(t.dim).child(r.state === "running" ? `${r.done}/${r.total}` : `${r.total}`)))
      .children(r.state === "passed" || r.total < 2 ? [] : r.jobs.filter((j) => j.state !== "passed").map((j, k) =>
        h_flex().id(`${id}-job-${i}-${k}`).pl(48).pr(12).py(1).gap(6).items_center().text_size(11).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openUrl(j.url, cx))
          .child(this.icon(t, j.state, 10)).child(div().flex_1().truncate().text_color(t.dim).child(j.name)))));
  }

  row(t, id, title, sub, item, url) {
    const state = this.summaryState(item), expanded = this.open.has(id);
    const running = item.runs.filter((r) => r.state === "running");
    const detail = running.length ? `${running.length === 1 ? running[0].name : `${running.length} runs`} ${running.reduce((s, r) => s + r.done, 0)}/${running.reduce((s, r) => s + r.total, 0)}`
      : item.total ? `checks ${item.runs.filter((r) => r.state === "passed").length}/${item.runs.length}` : "no checks";
    return v_flex().child(
      h_flex().id(id).px(12).py(5).gap(8).items_start().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { expanded ? this.open.delete(id) : this.open.add(id); cx.notify(); })
        .on_mouse_down("right", (_e, cx) => this.openUrl(url, cx))
        .child(div().pt(2).child(this.icon(t, state, 13)))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().gap(6).text_size(12.5).child(div().flex_none().text_color(t.dim).child(title)).child(div().flex_1().truncate().child(sub)))
          .child(div().text_size(11).text_color(t.dim).truncate().child(item.extra ? `${detail} · ${item.extra}` : detail))))
      .children(expanded ? this.runRows(t, item, id) : []);
  }

  render(_cx) {
    this.follow(); // the shown space may have moved to another machine since the last tick
    const t = theme(), s = this.s, d = s.data;
    const prs = (d?.prs ?? []).map((p) => {
      const bits = [this.reviewLabel(p), p.draft && "draft", p.conflict && "conflict"].filter(Boolean);
      return this.row(t, `pr-${p.repo}-${p.number}`, `${short(p.repo)} #${p.number}`, p.title, { ...p, extra: bits.join(" · ") }, p.url);
    });
    const watched = new Set(this.repoList());
    const branches = (d?.branches ?? []).filter((b) => watched.has(b.repo)).map((b) => this.row(t, `br-${b.repo}`, `${short(b.repo)} ${b.branch}`, b.headline, { ...b, extra: b.oid }, `https://github.com/${b.repo}/actions`));
    const open = (k) => !this.hidden.has(k);
    const actions = open("actions") ? (s.runs ? (s.runs.length ? s.runs.map((r) => this.runItem(t, r)) : [div().px(12).py(4).text_size(12).text_color(t.dim).child("No runs.")])
      : [div().px(12).py(4).text_size(12).text_color(t.dim).child(s.runsError ?? "Loading…")]) : [];
    return v_flex().id("gh-root").size_full().bg(t.surface).text_color(t.foreground)
      .child(this.header(t))
      .child(v_flex().id("gh-scroll").flex_1().overflow_y_scrollbar().pb(8)
        .child(this.section(t, "prs", "Pull requests", d ? d.prs.length : 0))
        .children(!open("prs") ? [] : d && !prs.length ? [div().px(12).py(4).text_size(12).text_color(t.dim).child("No open pull requests.")] : prs)
        .child(this.section(t, "actions", "Actions", s.runs?.length ?? 0))
        .children(s.runsError && s.runs && open("actions") ? [div().px(12).text_size(11).text_color(t.ansi1).child(`Actions: ${s.runsError}`)] : [])
        .children(actions)
        .children(branches.length ? [this.section(t, "branches", "Default branches", branches.length), ...(open("branches") ? branches : [])] : []));
  }
}
