// GraphQL text and parsing for the gh-status mod. No Herdr imports, so it is easy to test with node.

const SAFE = /^[A-Za-z0-9_.-]+$/;

const ROLLUP = `statusCheckRollup { state contexts(first: 100) { nodes { __typename
  ... on CheckRun { name status conclusion detailsUrl checkSuite { workflowRun { databaseId url workflow { name } } } }
  ... on StatusContext { context state targetUrl } } } }`;

const REPO_FIELDS = `nameWithOwner pushedAt defaultBranchRef { name target { ... on Commit { oid messageHeadline ${ROLLUP} } } }`;
const MAX_REPOS = 100; // my repos, most recently pushed first (owned and collaborator)
const ACTIVE_MS = 24 * 3600 * 1000; // a repo pushed this recently is watched in Actions and Default branches

/** One query: my repos and their default-branch rollups, my open PRs, plus each extra repo in `repos` ("owner/name"). */
export function buildQuery(repos) {
  const branches = repos.filter((r) => { const [o, n, ...x] = r.split("/"); return !x.length && SAFE.test(o ?? "") && SAFE.test(n ?? ""); })
    .map((r, i) => { const [o, n] = r.split("/");
      return `r${i}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { ${REPO_FIELDS} }`; });
  return `query {
  rateLimit { remaining resetAt }
  viewer { login repositories(first: ${MAX_REPOS}, isArchived: false, orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { ${REPO_FIELDS} } } }
  prs: search(query: "is:pr is:open author:@me archived:false sort:updated-desc", type: ISSUE, first: 50) {
    nodes { ... on PullRequest { number title url isDraft updatedAt reviewDecision mergeable headRefName
      repository { nameWithOwner }
      commits(last: 1) { nodes { commit { ${ROLLUP} } } } } }
  }
  ${branches.join("\n  ")}
}`;
}

const RUNNING = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]);
const BAD = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR", "ACTION_REQUIRED"]);

/** "running" | "failed" | "passed" | "neutral" for one check run or status context. */
function jobState(status, conclusion) {
  if (status && status !== "COMPLETED") return RUNNING.has(status) ? "running" : "neutral";
  if (BAD.has(conclusion)) return "failed";
  if (conclusion === "SUCCESS") return "passed";
  return "neutral"; // skipped, cancelled, neutral, stale
}

/** Groups a rollup's checks by workflow run; checks without a run (other CI, statuses) group by name. */
export function parseRollup(rollup) {
  if (!rollup) return { state: "NONE", runs: [], done: 0, total: 0 };
  const groups = new Map();
  for (const c of rollup.contexts?.nodes ?? []) {
    let job, run;
    if (c.__typename === "CheckRun") {
      const wr = c.checkSuite?.workflowRun;
      job = { name: c.name, state: jobState(c.status, c.conclusion), url: c.detailsUrl };
      run = { key: wr ? `run:${wr.databaseId}` : `chk:${c.name}`, name: wr?.workflow?.name ?? c.name, url: wr?.url ?? c.detailsUrl };
    } else if (c.__typename === "StatusContext") {
      job = { name: c.context, state: jobState(c.state === "PENDING" || c.state === "EXPECTED" ? "PENDING" : "COMPLETED", c.state), url: c.targetUrl };
      run = { key: `ctx:${c.context}`, name: c.context, url: c.targetUrl };
    } else continue;
    const g = groups.get(run.key) ?? { ...run, jobs: [] };
    g.jobs.push(job); groups.set(run.key, g);
  }
  const runs = [...groups.values()].map((g) => {
    const n = (s) => g.jobs.filter((j) => j.state === s).length;
    const state = n("running") ? "running" : n("failed") ? "failed" : n("passed") ? "passed" : "neutral";
    return { ...g, state, done: g.jobs.length - n("running"), total: g.jobs.length };
  });
  const rank = { running: 0, failed: 1, neutral: 2, passed: 3 };
  runs.sort((a, b) => rank[a.state] - rank[b.state] || a.name.localeCompare(b.name));
  return { state: rollup.state, runs, done: runs.reduce((s, r) => s + r.done, 0), total: runs.reduce((s, r) => s + r.total, 0) };
}

/** Repos GraphQL could not resolve for this login (no access, renamed, deleted). */
export function missingRepos(errors) {
  return (errors ?? []).map((e) => /Could not resolve to a Repository with the name '([^']+)'/.exec(e?.message ?? "")?.[1]).filter(Boolean);
}

/** Turns the GraphQL `data` (and any partial `errors`) into what the view draws. */
export function parse(data, errors = []) {
  const prs = (data.prs?.nodes ?? []).filter((p) => p?.number).map((p) => ({
    repo: p.repository.nameWithOwner, number: p.number, title: p.title, url: p.url, draft: p.isDraft,
    review: p.reviewDecision, conflict: p.mergeable === "CONFLICTING", updatedAt: p.updatedAt, branch: p.headRefName ?? "",
    ...parseRollup(p.commits?.nodes?.[0]?.commit?.statusCheckRollup),
  }));
  const mine = data.viewer?.repositories?.nodes ?? [];
  const extra = Object.keys(data).filter((k) => /^r\d+$/.test(k)).map((k) => data[k]);
  const seen = new Set();
  const branches = [...mine, ...extra].filter((r) => r?.defaultBranchRef && !seen.has(r.nameWithOwner) && seen.add(r.nameWithOwner))
    .map((r) => { const t = r.defaultBranchRef.target ?? {};
      return { repo: r.nameWithOwner, branch: r.defaultBranchRef.name, headline: t.messageHeadline ?? "", oid: (t.oid ?? "").slice(0, 7),
        pushedAt: Date.parse(r.pushedAt) || 0, ...parseRollup(t.statusCheckRollup) }; });
  return { prs, branches, mine: mine.map((r) => r?.nameWithOwner).filter(Boolean), rate: data.rateLimit ?? null, login: data.viewer?.login ?? null,
    missing: missingRepos(errors) };
}

const VALID_REPO = /^[\w.-]+\/[\w.-]+$/;

/** Repos worth watching now: open PRs, `extra`, pushed in the last day, or with a run in progress on the default branch. */
export function activeRepos(data, extra = [], now = Date.now()) {
  const busy = (b) => now - b.pushedAt < ACTIVE_MS || b.runs.some((r) => r.state === "running");
  const missing = new Set(data?.missing ?? []); // an extra repo this machine's login can't see
  const repos = [...(data?.prs ?? []).map((p) => p.repo), ...extra.filter((r) => !missing.has(r)), ...(data?.branches ?? []).filter(busy).map((b) => b.repo)];
  return [...new Set(repos)].filter((r) => VALID_REPO.test(r));
}

/** True when gh's error looks like a rate limit (primary or secondary). */
export const isRateLimit = (text) => /rate limit|secondary|abuse|HTTP 403|HTTP 429/i.test(text ?? "");

/** Actions REST `workflow_runs` → rows for the view. */
export function parseRuns(repo, json) {
  return (json.workflow_runs ?? []).map((r) => ({
    repo, id: r.id, name: r.name ?? r.display_title ?? `run ${r.id}`, title: r.display_title ?? "", branch: r.head_branch ?? "", event: r.event ?? "",
    url: r.html_url, at: Date.parse(r.run_started_at ?? r.created_at) || 0,
    state: jobState((r.status ?? "").toUpperCase(), (r.conclusion ?? "").toUpperCase()), done: null, total: null,
  }));
}

const MAX_BRANCHES = 5; // branch-filtered requests per repo per poll: the Actions API rate-limits early
export const RUNS_PER_REPO = 30; // page size costs nothing: the rate limit counts requests, not runs

/** Filtered Actions REST paths for one repo: runs I triggered, plus runs on my PRs' branches (most recent first). */
export function runsPaths(repo, login, branches) {
  const base = `repos/${repo}/actions/runs`;
  const paths = login ? [`${base}?actor=${encodeURIComponent(login)}&per_page=${RUNS_PER_REPO}`] : [];
  for (const b of [...new Set(branches.filter(Boolean))].slice(0, MAX_BRANCHES)) paths.push(`${base}?branch=${encodeURIComponent(b)}&per_page=3`);
  return paths;
}

/** Flattens lists of runs, keeping the first of each run id. */
export function mergeRuns(lists) {
  const seen = new Set();
  return lists.flat().filter((r) => !seen.has(r.id) && seen.add(r.id));
}

/** Rows for the Actions list: running first, then newest; at most `perRepo` per repo, so one busy repo can't hide the others. */
export function pickRuns(runs, perRepo = RUNS_PER_REPO) {
  const sorted = [...runs].sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || b.at - a.at);
  const count = new Map();
  return sorted.filter((r) => { const n = (count.get(r.repo) ?? 0) + 1; count.set(r.repo, n); return n <= perRepo; });
}

/** The machine of the shown space (`hc machine ls` name), or null for this computer. */
export function shownMachine(spaces) {
  return (spaces ?? []).find((s) => s?.active)?.machine ?? null;
}

/** Panel text for a failed `gh` call. `rejected`: exec could not start it (vs. gh exiting non-zero). */
export function describeError(msg, { machine = null, rejected = false, limited = false } = {}) {
  const text = String(msg ?? "");
  const where = machine ? ` on ${machine}` : "";
  if (/auth login|not logged|gh auth|authentication/i.test(text)) return machine ? `gh is not logged in${where}: run \`gh auth login\` there` : "gh is not logged in: run `gh auth login`";
  if (/ENOENT|not found|No such file/i.test(text)) return `gh (GitHub CLI) was not found${where}`;
  if (rejected && machine) return `can't reach ${machine}`;
  if (limited || isRateLimit(text)) return "GitHub rate limit: backing off";
  return text.split("\n")[0].slice(0, 120);
}
