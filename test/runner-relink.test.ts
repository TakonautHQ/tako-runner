import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type RelinkReport,
	type RunnerDaemonConfig,
	loadRunnerDaemonConfig,
	RunnerApiClient,
	resolveRunnerRepositoryRoot,
	runRunnerDaemon,
	saveRunnerDaemonConfig,
	saveRunnerRepositoryBindings,
} from "../src/runner";
import { relinkBindings, runRelinkIfRequested } from "../src/runner-relink";
import type { RunnerSetupCatalog } from "../src/runner-setup";

const OLD = "project-cc";
const NEW = "project-ccn";

const catalog: RunnerSetupCatalog = {
	organization: { id: "org-1", name: "Cureocity" },
	runner: { id: "runner-1", name: "Mac mini", capacity: 1 },
	projects: [
		{
			id: NEW,
			name: "Cureocity 2.0",
			key: "CCN",
			repositories: [
				{ id: "repo-api", owner: "acme", name: "api", default_branch: "main" },
				{ id: "repo-app", owner: "acme", name: "app", default_branch: "main" },
				{ id: "repo-new", owner: "acme", name: "never-bound", default_branch: "main" },
			],
		},
	],
};

const bindings = () => ({
	"repo-api": { projectId: OLD, path: "/Users/dev/api", trustedNative: true },
	"repo-app": { projectId: NEW, path: "/Users/dev/app" },
});

const baseConfig = (): RunnerDaemonConfig => ({
	serverUrl: "https://takonaut.test",
	organizationId: "org-1",
	credential: "tkr_secret",
	pollIntervalMs: 2_000,
	leaseSeconds: 90,
	repositories: {},
	repositoryBindings: bindings(),
});

function fakeApi(requested = true, catalogValue: RunnerSetupCatalog = catalog) {
	const reports: RelinkReport[] = [];
	return {
		reports,
		api: {
			relinkRequested: vi.fn(async () => requested),
			setupCatalog: vi.fn(async () => catalogValue),
			advertiseCapabilities: vi.fn(async () => ({ status: "updated" })),
			reportRelink: vi.fn(async (report: RelinkReport) => {
				reports.push(report);
				return { requested: false };
			}),
		},
	};
}

describe("relinkBindings", () => {
	it("changes only projectId and keeps path and trustedNative", () => {
		const plan = relinkBindings(bindings(), catalog);
		expect(plan.bindings).toEqual({
			"repo-api": { projectId: NEW, path: "/Users/dev/api", trustedNative: true },
			"repo-app": { projectId: NEW, path: "/Users/dev/app" },
		});
		expect(plan.changes).toEqual([
			{
				repositoryId: "repo-api",
				fullName: "acme/api",
				fromProjectId: OLD,
				toProjectId: NEW,
				toProjectName: "Cureocity 2.0",
			},
		]);
		expect(plan.missing).toEqual([]);
	});

	it("never adds a repository the Runner did not have", () => {
		const plan = relinkBindings(bindings(), catalog);
		expect(Object.keys(plan.bindings).sort()).toEqual(["repo-api", "repo-app"]);
	});

	it("keeps a repository missing from the catalog as it is and names it", () => {
		const plan = relinkBindings(
			{ ...bindings(), "repo-gone": { projectId: OLD, path: "/Users/dev/gone" } },
			catalog,
		);
		expect(plan.bindings["repo-gone"]).toEqual({ projectId: OLD, path: "/Users/dev/gone" });
		expect(plan.missing).toEqual(["repo-gone"]);
	});
});

describe("runRelinkIfRequested", () => {
	it("does nothing when nobody asked", async () => {
		const { api, reports } = fakeApi(false);
		const save = vi.fn();
		expect(await runRelinkIfRequested(baseConfig(), api, save)).toBeNull();
		expect(api.setupCatalog).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		expect(reports).toEqual([]);
	});

	it("saves new links, updates the running config, re-advertises and reports updated", async () => {
		const config = baseConfig();
		const { api, reports } = fakeApi();
		const save = vi.fn();
		const report = await runRelinkIfRequested(config, api, save);
		expect(save).toHaveBeenCalledOnce();
		expect(save.mock.calls[0][0]["repo-api"]).toEqual({
			projectId: NEW,
			path: "/Users/dev/api",
			trustedNative: true,
		});
		expect(config.repositoryBindings?.["repo-api"].projectId).toBe(NEW);
		expect(api.advertiseCapabilities).toHaveBeenCalledOnce();
		expect(report).toEqual({
			status: "updated",
			repositories: [
				{ repository_id: "repo-api", from_project_id: OLD, to_project_id: NEW },
			],
		});
		expect(reports).toEqual([report]);
	});

	it("reports unchanged and writes nothing when every link is right", async () => {
		const config = baseConfig();
		config.repositoryBindings = {
			"repo-api": { projectId: NEW, path: "/Users/dev/api" },
		};
		const { api, reports } = fakeApi();
		const save = vi.fn();
		await runRelinkIfRequested(config, api, save);
		expect(save).not.toHaveBeenCalled();
		expect(api.advertiseCapabilities).not.toHaveBeenCalled();
		expect(reports[0]).toEqual({ status: "unchanged", repositories: [] });
	});

	it("reports failed with the reason and what to do when the catalog can not be read", async () => {
		const config = baseConfig();
		const { api, reports } = fakeApi();
		api.setupCatalog.mockRejectedValueOnce(new Error("Takonaut Runner API 503: down"));
		const save = vi.fn();
		await runRelinkIfRequested(config, api, save);
		expect(save).not.toHaveBeenCalled();
		expect(config.repositoryBindings).toEqual(bindings());
		expect(reports[0].status).toBe("failed");
		expect(reports[0].reason).toContain("Takonaut Runner API 503: down");
		expect(reports[0].reason).toContain("click Re-link repositories again");
	});

	it("reports failed when a bound repository is in no Project the Runner serves", async () => {
		const config = baseConfig();
		config.repositoryBindings = {
			"repo-gone": { projectId: OLD, path: "/Users/dev/gone" },
		};
		const { api, reports } = fakeApi();
		await runRelinkIfRequested(config, api, vi.fn());
		expect(reports[0].status).toBe("failed");
		expect(reports[0].reason).toContain("repo-gone");
		expect(reports[0].reason).toContain("add the Project to this Runner");
	});

	it("still reports updated when the re-advertisement fails", async () => {
		const { api, reports } = fakeApi();
		api.advertiseCapabilities.mockRejectedValueOnce(new Error("offline"));
		await runRelinkIfRequested(baseConfig(), api, vi.fn());
		expect(reports[0].status).toBe("updated");
	});
});

describe("saveRunnerRepositoryBindings", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("rewrites only the bindings and keeps runner.json.bak", () => {
		const root = mkdtempSync(join(tmpdir(), "takonaut-runner-relink-"));
		roots.push(root);
		const paths = {
			configPath: join(root, "runner.json"),
			credentialPath: join(root, "runner-credentials.json"),
		};
		saveRunnerDaemonConfig(baseConfig(), paths);
		const before = readFileSync(paths.configPath, "utf8");
		const credentialsBefore = readFileSync(paths.credentialPath, "utf8");

		saveRunnerRepositoryBindings(relinkBindings(bindings(), catalog).bindings, paths);

		const backup = `${paths.configPath}.bak`;
		expect(existsSync(backup)).toBe(true);
		expect(JSON.parse(readFileSync(backup, "utf8"))).toEqual(JSON.parse(before));
		expect(statSync(backup).mode & 0o777).toBe(0o600);
		expect(readFileSync(paths.credentialPath, "utf8")).toBe(credentialsBefore);
		const loaded = loadRunnerDaemonConfig(paths);
		expect(loaded.repositoryBindings).toEqual({
			"repo-api": { projectId: NEW, path: "/Users/dev/api", trustedNative: true },
			"repo-app": { projectId: NEW, path: "/Users/dev/app" },
		});
	});
});

describe("resolveRunnerRepositoryRoot", () => {
	it("says what to do when a repository moved to another Project", () => {
		const config = baseConfig();
		expect(() =>
			resolveRunnerRepositoryRoot(config, {
				project_id: NEW,
				reviewed_repository_id: "repo-api",
				repository: { id: "repo-api", owner: "acme", name: "api", default_branch: "main" },
			} as unknown as Parameters<typeof resolveRunnerRepositoryRoot>[1]),
		).toThrow(
			`Repository acme/api (repo-api) now belongs to Project ${NEW}, but this Runner still links it to Project ${OLD}. In Takonaut open Settings > Agents > Runners and click Re-link repositories, or run tako-runner repos sync.`,
		);
	});
});

describe("RunnerApiClient re-link calls", () => {
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

	it("advertises the Project of each binding", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return json({ status: "updated" });
		});
		const config = { ...baseConfig(), repositoryBindings: { "repo-app": { projectId: NEW, path: "/Users/dev/app" } } };
		await new RunnerApiClient(config, fetchImpl as unknown as typeof fetch).advertiseCapabilities([]);
		expect(bodies[0].repository_bindings).toEqual([{ repository_id: "repo-app", project_id: NEW }]);
	});

	it("advertises without bindings to a Takonaut that refuses the field", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body));
			bodies.push(body);
			return "repository_bindings" in body
				? json({ detail: [{ loc: ["body", "repository_bindings"], msg: "Extra inputs are not permitted" }] }, 422)
				: json({ status: "updated" });
		});
		const config = { ...baseConfig(), repositoryBindings: { "repo-app": { projectId: NEW, path: "/Users/dev/app" } } };
		const client = new RunnerApiClient(config, fetchImpl as unknown as typeof fetch);
		await client.advertiseCapabilities([]);
		await client.advertiseCapabilities([]);
		expect(bodies.map((body) => "repository_bindings" in body)).toEqual([true, false, false]);
	});

	it("reads the request and treats an older Takonaut (404) as no request", async () => {
		const answers = [json({ requested: true }), json({ detail: "Not Found" }, 404)];
		const fetchImpl = vi.fn(async () => answers.shift() as Response);
		const client = new RunnerApiClient(baseConfig(), fetchImpl as unknown as typeof fetch);
		expect(await client.relinkRequested()).toBe(true);
		expect(await client.relinkRequested()).toBe(false);
		expect(await client.relinkRequested()).toBe(false);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("posts the result", async () => {
		const calls: [string, RequestInit | undefined][] = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push([String(url), init]);
			return json({ requested: false });
		});
		await new RunnerApiClient(baseConfig(), fetchImpl as unknown as typeof fetch).reportRelink({
			status: "unchanged",
			repositories: [],
		});
		expect(calls[0][0]).toBe("https://takonaut.test/api/runner/relink/result");
		expect(calls[0][1]?.method).toBe("POST");
		expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ status: "unchanged", repositories: [] });
	});
});

describe("Runner daemon re-link", () => {
	const roots: string[] = [];
	afterEach(() => {
		vi.unstubAllGlobals();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("re-links on its normal poll when a person asked, then reports once", async () => {
		const root = mkdtempSync(join(tmpdir(), "takonaut-runner-relink-daemon-"));
		roots.push(root);
		const paths = {
			configPath: join(root, "runner.json"),
			credentialPath: join(root, "runner-credentials.json"),
		};
		saveRunnerDaemonConfig(baseConfig(), paths);
		const config = { ...loadRunnerDaemonConfig(paths), pollIntervalMs: 250 };
		let asked = true;
		const results: unknown[] = [];
		const controller = new AbortController();
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
				const path = new URL(String(url)).pathname;
				if (path === "/api/runner/relink") return json({ requested: asked });
				if (path === "/api/runner/setup-catalog") return json(catalog);
				if (path === "/api/runner/relink/result") {
					asked = false;
					results.push(JSON.parse(String(init?.body)));
					controller.abort();
					return json({ requested: false });
				}
				return json({ status: "updated" });
			}),
		);
		await runRunnerDaemon(config, {
			signal: controller.signal,
			stopMarkerPath: join(root, "stop"),
			runOnce: async () => false,
			configPaths: paths,
			relinkCheckIntervalMs: 0,
			log: () => undefined,
		});
		expect(results).toEqual([
			{
				status: "updated",
				repositories: [{ repository_id: "repo-api", from_project_id: OLD, to_project_id: NEW }],
			},
		]);
		expect(loadRunnerDaemonConfig(paths).repositoryBindings?.["repo-api"]).toEqual({
			projectId: NEW,
			path: "/Users/dev/api",
			trustedNative: true,
		});
		expect(existsSync(`${paths.configPath}.bak`)).toBe(true);
	});
});
