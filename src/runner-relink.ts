/**
 * Re-link repositories.
 *
 * runner.json links each bound repository to a Project. When a repository
 * moves to another Project in Takonaut, that link goes out of date and the
 * Runner refuses the repository's jobs. A person clicks "Re-link repositories"
 * on the Runner in Takonaut; at its next check-in the Runner sets each bound
 * repository's Project from its setup catalog and reports the result.
 *
 * A re-link only changes `projectId`. It never changes a path, never clones,
 * never drops `trustedNative` and never adds a repository the Runner did not
 * have.
 */
import type {
	RelinkReport,
	RunnerConfigPaths,
	RunnerDaemonConfig,
	RunnerRepositoryBinding,
} from "./runner";
import type { RunnerSetupCatalog } from "./runner-setup";

export interface RelinkChange {
	repositoryId: string;
	fullName: string;
	fromProjectId: string;
	toProjectId: string;
	toProjectName: string;
}

export interface RelinkPlan {
	bindings: Record<string, RunnerRepositoryBinding>;
	changes: RelinkChange[];
	/** Bound repositories that are in no Project of the catalog. */
	missing: string[];
}

/** New bindings with each bound repository's Project taken from the catalog. */
export function relinkBindings(
	bindings: Record<string, RunnerRepositoryBinding>,
	catalog: RunnerSetupCatalog,
): RelinkPlan {
	const catalogProject = new Map<
		string,
		{ projectId: string; projectName: string; fullName: string }
	>();
	for (const project of catalog.projects) {
		for (const repository of project.repositories) {
			catalogProject.set(repository.id, {
				projectId: project.id,
				projectName: project.name,
				fullName: `${repository.owner}/${repository.name}`,
			});
		}
	}
	const next: Record<string, RunnerRepositoryBinding> = {};
	const changes: RelinkChange[] = [];
	const missing: string[] = [];
	for (const [repositoryId, binding] of Object.entries(bindings)) {
		const target = catalogProject.get(repositoryId);
		if (!target) {
			missing.push(repositoryId);
			next[repositoryId] = binding;
			continue;
		}
		if (target.projectId !== binding.projectId) {
			changes.push({
				repositoryId,
				fullName: target.fullName,
				fromProjectId: binding.projectId,
				toProjectId: target.projectId,
				toProjectName: target.projectName,
			});
		}
		next[repositoryId] = { ...binding, projectId: target.projectId };
	}
	return { bindings: next, changes, missing };
}

export interface RelinkApi {
	relinkRequested(): Promise<boolean>;
	setupCatalog(): Promise<RunnerSetupCatalog>;
	advertiseCapabilities(): Promise<unknown>;
	reportRelink(result: RelinkReport): Promise<unknown>;
}

function message(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

function missingReason(missing: string[]): string {
	return `${missing.length === 1 ? "Repository" : "Repositories"} ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} in no Project this Runner serves. In Takonaut add the Project to this Runner, then click Re-link repositories again.`;
}

/**
 * Re-link when a person asked for it. Returns the report sent, or null when
 * nothing was asked. Updates `config.repositoryBindings` in place so the
 * running daemon uses the new links at once.
 */
export async function runRelinkIfRequested(
	config: RunnerDaemonConfig,
	api: RelinkApi,
	save: (
		bindings: Record<string, RunnerRepositoryBinding>,
		paths?: RunnerConfigPaths,
	) => void,
	options: { paths?: RunnerConfigPaths; log?: (line: string) => void } = {},
): Promise<RelinkReport | null> {
	if (!(await api.relinkRequested())) return null;
	const log = options.log ?? (() => undefined);
	let report: RelinkReport;
	try {
		const bindings = config.repositoryBindings;
		if (bindings === undefined) {
			throw new Error(
				"this Runner has no repository bindings (an older runner.json). Run tako-runner repos sync on the machine",
			);
		}
		const catalog = await api.setupCatalog();
		const plan = relinkBindings(bindings, catalog);
		if (plan.changes.length > 0) {
			save(plan.bindings, options.paths);
			config.repositoryBindings = plan.bindings;
		}
		const repositories = plan.changes.map((change) => ({
			repository_id: change.repositoryId,
			from_project_id: change.fromProjectId,
			to_project_id: change.toProjectId,
		}));
		if (plan.changes.length > 0) {
			report = {
				status: "updated",
				repositories,
				...(plan.missing.length > 0 ? { reason: missingReason(plan.missing) } : {}),
			};
		} else if (plan.missing.length > 0) {
			report = { status: "failed", repositories, reason: missingReason(plan.missing) };
		} else {
			report = { status: "unchanged", repositories };
		}
		for (const change of plan.changes) {
			log(`Re-linked ${change.fullName} to Project ${change.toProjectName}`);
		}
		if (plan.changes.length > 0) {
			try {
				// Takonaut compares these links with each repository's Project.
				await api.advertiseCapabilities();
			} catch (error) {
				// runner.json is already right; the next advertisement carries it.
				log(`Re-linked repositories not advertised yet: ${message(error)}`);
			}
		}
	} catch (error) {
		report = {
			status: "failed",
			repositories: [],
			reason: `Re-link failed on the Runner: ${message(error)}. Run tako-runner doctor on the machine, then click Re-link repositories again.`,
		};
	}
	await api.reportRelink(report);
	log(`Re-link repositories: ${report.status}${report.reason ? ` (${report.reason})` : ""}`);
	return report;
}
