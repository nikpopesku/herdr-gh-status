import assert from "node:assert/strict";
import { test } from "node:test";
import { activeRepos, buildQuery, describeError, isRateLimit, mergeRuns, missingRepos, parse, parseRollup, parseRuns, pickRuns, runsPaths, shownMachine } from "../mods/gh-status/query.js";

const run = (id, name) => ({ databaseId: id, url: `https://github.com/o/r/actions/runs/${id}`, workflow: { name } });
const check = (name, status, conclusion, wr) => ({
  __typename: "CheckRun", name, status, conclusion, detailsUrl: `https://example.test/${name}`, checkSuite: { workflowRun: wr },
});

test("buildQuery adds an alias per valid repo and drops unsafe names", () => {
  const q = buildQuery(["o/a", "o/b", "bad repo/x", "o/c/d", "o/inj\"ect"]);
  assert.match(q, /r0: repository\(owner: "o", name: "a"\)/);
  assert.match(q, /r1: repository\(owner: "o", name: "b"\)/);
  assert.doesNotMatch(q, /r2:/);
  assert.match(q, /author:@me/);
  assert.match(q, /viewer \{ login repositories\(first: 100, isArchived: false, orderBy: \{ field: PUSHED_AT, direction: DESC \}\)/);
  assert.match(q, /headRefName/);
});

test("parseRollup groups checks by workflow run and counts progress", () => {
  const r = parseRollup({ state: "PENDING", contexts: { nodes: [
    check("unit", "COMPLETED", "SUCCESS", run(1, "CI")),
    check("lint", "IN_PROGRESS", null, run(1, "CI")),
    check("deploy", "COMPLETED", "FAILURE", run(2, "Deploy")),
    { __typename: "StatusContext", context: "ci/other", state: "SUCCESS", targetUrl: "https://example.test/s" },
  ] } });
  assert.equal(r.runs.length, 3);
  const ci = r.runs.find((x) => x.name === "CI");
  assert.deepEqual([ci.state, ci.done, ci.total], ["running", 1, 2]);
  assert.equal(r.runs.find((x) => x.name === "Deploy").state, "failed");
  assert.equal(r.runs.find((x) => x.name === "ci/other").state, "passed");
  assert.equal(r.runs[0].state, "running", "running runs sort first");
});

test("parseRollup handles a missing rollup", () => {
  assert.deepEqual(parseRollup(null), { state: "NONE", runs: [], done: 0, total: 0 });
});

test("skipped and cancelled checks are neutral, not failures", () => {
  const r = parseRollup({ state: "SUCCESS", contexts: { nodes: [check("a", "COMPLETED", "SKIPPED", run(3, "W")), check("b", "COMPLETED", "CANCELLED", run(4, "X"))] } });
  assert.deepEqual(r.runs.map((x) => x.state), ["neutral", "neutral"]);
});

test("parse maps PRs and default branches", () => {
  const data = {
    rateLimit: { remaining: 4900, resetAt: "2026-01-01T00:00:00Z" },
    viewer: { login: "me" },
    prs: { nodes: [
      { number: 7, title: "T", url: "u", isDraft: true, updatedAt: "x", reviewDecision: "APPROVED", mergeable: "CONFLICTING", headRefName: "feat/x",
        repository: { nameWithOwner: "o/r" },
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [check("t", "COMPLETED", "SUCCESS", run(9, "CI"))] } } } }] } },
      {},
    ] },
    r0: { nameWithOwner: "o/r", defaultBranchRef: { name: "main", target: { oid: "abcdef123456", messageHeadline: "msg", statusCheckRollup: null } } },
    r1: { nameWithOwner: "o/empty", defaultBranchRef: null },
  };
  const m = parse(data);
  assert.equal(m.prs.length, 1, "empty search nodes are dropped");
  assert.deepEqual([m.prs[0].repo, m.prs[0].number, m.prs[0].draft, m.prs[0].conflict, m.prs[0].review], ["o/r", 7, true, true, "APPROVED"]);
  assert.deepEqual(m.branches.map((b) => [b.repo, b.branch, b.oid]), [["o/r", "main", "abcdef1"]]);
  assert.equal(m.rate.remaining, 4900);
  assert.equal(m.login, "me");
  assert.equal(m.prs[0].branch, "feat/x");
});

test("parse copes with no PRs", () => {
  assert.deepEqual(parse({ prs: { nodes: [] } }), { prs: [], branches: [], mine: [], rate: null, login: null, missing: [] });
});

const repo = (name, pushedAt, contexts = []) => ({
  nameWithOwner: name, pushedAt, defaultBranchRef: { name: "main", target: { oid: "abc1234", messageHeadline: "m", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: contexts } } } },
});

test("parse reads my repos from the viewer and dedupes aliased extras", () => {
  const m = parse({
    viewer: { login: "me", repositories: { nodes: [repo("me/a", "2026-01-02T00:00:00Z"), repo("me/b", "2026-01-01T00:00:00Z")] } },
    prs: { nodes: [] },
    r0: repo("me/a", "2026-01-02T00:00:00Z"),
    r1: repo("org/x", "2025-01-01T00:00:00Z"),
  });
  assert.deepEqual(m.mine, ["me/a", "me/b"]);
  assert.deepEqual(m.branches.map((b) => b.repo), ["me/a", "me/b", "org/x"]);
  assert.equal(m.branches[0].pushedAt, Date.parse("2026-01-02T00:00:00Z"));
});

test("activeRepos: open PRs, extras, pushed in the last day, or running", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const m = parse({
    viewer: { login: "me", repositories: { nodes: [
      repo("me/fresh", "2026-01-10T00:00:00Z"),
      repo("me/stale", "2025-06-01T00:00:00Z"),
      repo("me/dispatched", "2025-06-01T00:00:00Z", [check("deploy", "IN_PROGRESS", null, run(5, "Deploy"))]),
    ] } },
    prs: { nodes: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: "other/pr" } }] },
  });
  assert.deepEqual(activeRepos(m, ["me/pinned", "bad name"], now), ["other/pr", "me/pinned", "me/fresh", "me/dispatched"]);
  assert.deepEqual(activeRepos(null), []);
});

test("parseRuns maps REST workflow runs", () => {
  const runs = parseRuns("o/r", { workflow_runs: [
    { id: 1, name: "staging_deploy", status: "in_progress", conclusion: null, head_branch: "master", event: "push", html_url: "u", run_started_at: "2026-01-01T00:00:00Z" },
    { id: 2, name: "test", status: "completed", conclusion: "failure", head_branch: "x", event: "pull_request", html_url: "u2", created_at: "2026-01-01T00:00:00Z" },
  ] });
  assert.deepEqual(runs.map((r) => r.state), ["running", "failed"]);
  assert.equal(runs[0].repo, "o/r");
  assert.deepEqual(parseRuns("o/r", {}), []);
});

test("isRateLimit recognises primary and secondary limits", () => {
  assert.ok(isRateLimit("HTTP 403: API rate limit exceeded"));
  assert.ok(isRateLimit("You have exceeded a secondary rate limit"));
  assert.ok(!isRateLimit("HTTP 404: Not Found"));
  assert.ok(!isRateLimit(undefined));
});

test("runsPaths asks GitHub to filter by actor and by my PR branches", () => {
  const paths = runsPaths("o/r", "me", ["feat/x", "fix", "feat/x", "", "a", "b", "c", "d"]);
  assert.deepEqual(paths, [
    "repos/o/r/actions/runs?actor=me&per_page=30",
    "repos/o/r/actions/runs?branch=feat%2Fx&per_page=3",
    "repos/o/r/actions/runs?branch=fix&per_page=3",
    "repos/o/r/actions/runs?branch=a&per_page=3",
    "repos/o/r/actions/runs?branch=b&per_page=3",
    "repos/o/r/actions/runs?branch=c&per_page=3",
  ], "branches deduped, empty dropped, capped at 5");
  assert.deepEqual(runsPaths("o/r", null, []), [], "no login and no branches: no unfiltered request");
  assert.deepEqual(runsPaths("o/r", null, ["x"]), ["repos/o/r/actions/runs?branch=x&per_page=3"]);
  for (const p of paths) assert.match(p, /\?(actor|branch)=/);
});

test("mergeRuns drops runs seen in more than one list", () => {
  const merged = mergeRuns([[{ id: 1, n: "a" }, { id: 2 }], [{ id: 1, n: "b" }, { id: 3 }]]);
  assert.deepEqual(merged.map((r) => r.id), [1, 2, 3]);
  assert.equal(merged[0].n, "a", "first wins");
});

test("shownMachine follows the active space, null for this computer", () => {
  assert.equal(shownMachine([{ active: false, machine: "niku@localhost" }, { active: true, machine: null }]), null);
  assert.equal(shownMachine([{ active: false, machine: null }, { active: true, machine: "niku@localhost" }]), "niku@localhost");
  assert.equal(shownMachine([]), null);
  assert.equal(shownMachine(undefined), null);
});

test("describeError names the machine for login, missing gh and unreachable", () => {
  assert.equal(describeError("To get started with GitHub CLI, please run:  gh auth login"), "gh is not logged in: run `gh auth login`");
  assert.equal(describeError("not logged into any GitHub hosts", { machine: "m1" }), "gh is not logged in on m1: run `gh auth login` there");
  assert.equal(describeError("spawn gh ENOENT", { machine: "m1", rejected: true }), "gh (GitHub CLI) was not found on m1");
  assert.equal(describeError("spawn gh ENOENT", { rejected: true }), "gh (GitHub CLI) was not found");
  assert.equal(describeError("connection refused", { machine: "m1", rejected: true }), "can't reach m1");
  assert.equal(describeError("HTTP 429: slow down"), "GitHub rate limit: backing off");
  assert.equal(describeError("boom\nstack"), "boom");
});

test("an extra repo this login can't see is dropped from Actions, not fatal", () => {
  const errors = [{ message: "Could not resolve to a Repository with the name 'Org/private'." }, { message: "something else" }];
  assert.deepEqual(missingRepos(errors), ["Org/private"]);
  const m = parse({ viewer: { login: "me", repositories: { nodes: [] } }, prs: { nodes: [] }, r0: null }, errors);
  assert.deepEqual(m.missing, ["Org/private"]);
  assert.deepEqual(activeRepos(m, ["Org/private", "Org/ok"]), ["Org/ok"]);
});

test("pickRuns puts running first, then newest, and caps each repo separately", () => {
  const run = (repo, id, at, state = "passed") => ({ repo, id, at, state });
  const busy = Array.from({ length: 5 }, (_, i) => run("o/busy", i, 100 + i));
  const picked = pickRuns([...busy, run("o/quiet", 9, 1), run("o/busy", 7, 50, "running")], 3);
  assert.deepEqual(picked.map((r) => r.id), [7, 4, 3, 9], "running first; busy capped at 3; quiet's old run still shown");
  assert.equal(pickRuns(busy).length, 5, "default cap is per repo, not 15 overall");
});
