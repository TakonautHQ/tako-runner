// A planning turn that needs a takonaut-grill block: the Runner must send the
// block even when the Planner wrote it in an earlier assistant message, or
// left it out of the final message.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Text = { type: "text"; text: string };
type Message =
	| { role: "user"; content: Text[] }
	| {
			role: "assistant";
			content: Text[];
			stopReason: string;
			provider: string;
			model: string;
			usage: { input: number; output: number };
	  };

// One entry per session.prompt call: the assistant texts that call adds.
let script: string[][] = [];
// Messages already in the session before this turn (a warm session).
let earlier: Message[] = [];
const prompts: string[] = [];

function assistant(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		provider: "faux",
		model: "faux-1",
		usage: { input: 1, output: 1 },
	};
}

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		createAgentSession: vi.fn(async () => {
			const messages: Message[] = [...earlier];
			return {
				session: {
					messages,
					subscribe: () => () => undefined,
					prompt: async (text: string) => {
						prompts.push(text);
						messages.push({ role: "user", content: [{ type: "text", text }] });
						for (const reply of script.shift() ?? []) messages.push(assistant(reply));
					},
					abort: async () => undefined,
					steer: async () => undefined,
					dispose: () => undefined,
				},
			};
		}),
	};
});

vi.mock("../src/models", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/models")>();
	return {
		...actual,
		openRunnerModels: vi.fn(async () => ({ modelRuntime: {} })),
		chooseModel: vi.fn(async () => ({})),
	};
});

const { runPiAnalysis } = await import("../src/runner");
const { GRILL_BLOCK_RETRY_PROMPT, lastGrillBlock, needsGrillBlock } = await import("../src/planning");

const BLOCK = '```takonaut-grill\n{"kind": "brief", "gaps": []}\n```';
const OLD_BLOCK = '```takonaut-grill\n{"kind": "round", "questions": []}\n```';

function planningClaim(instruction: string) {
	return {
		run_id: "0b6f8c2e-1d7a-4c55-9a1f-000000000001",
		run_token: "token",
		mode: "planning",
		project_id: "p",
		event_key: "e",
		input: instruction,
		trigger_payload: {
			grill_session_id: "0b6f8c2e-1d7a-4c55-9a1f-1f2e3d4c5b6a",
			run_now_by: "11111111-1111-1111-1111-111111111111",
		},
		definition_snapshot: {
			agent_profile_id: "a",
			agent_profile_revision_id: "r",
			agent_profile_revision_hash: "h",
			agent_profile_snapshot: {},
		},
		revision_spec: {},
		operation_snapshot: {},
		publication_specs: [],
		reviewed_repository_id: "repo",
		repository: { owner: "o", name: "n" },
		reviewed_head_sha: "sha",
	} as unknown as Parameters<typeof runPiAnalysis>[0];
}

const BRIEF_TURN =
	"Start this Planning session with an opening brief.\nReply with exactly one fenced block, in this form:\n" +
	"```takonaut-grill\n{ ...JSON as described below... }\n```\nThe block must be valid JSON.";
const CHAT_TURN = "What does the login flow do?";
// A round, a round summary or a clarify answer (GRILL_BLOCK_FORMAT in the backend).
const ROUND_TURN =
	"Ask the next round.\nEnd your reply with exactly one fenced block, after your Markdown, in this form:\n" +
	"```takonaut-grill\n{ ...JSON as described below... }\n```\nThe block must be valid JSON.";

let cwd: string;
const saved = { ...process.env };

beforeAll(() => {
	const root = mkdtempSync(join(tmpdir(), "tako-grill-block-"));
	cwd = mkdtempSync(join(root, "repo-"));
	process.env.HOME = root;
	process.env.TAKONAUT_RUNNER_PLANNING_SESSIONS = join(root, "planning");
	process.env.TAKONAUT_RUNNER_ARCHIVE_DAYS = "0";
});

afterAll(() => {
	process.env = saved;
});

beforeEach(() => {
	script = [];
	earlier = [];
	prompts.length = 0;
});

describe("planning turn that needs a takonaut-grill block", () => {
	it("sends the final message when it has the block (no retry)", async () => {
		script = [[`Here is the brief.\n\n${BLOCK}`]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(result.outputMarkdown).toContain(BLOCK);
		expect(prompts).toHaveLength(1);
	});

	it("takes the block from an earlier assistant message of this turn", async () => {
		script = [[`Reading the code first.\n\n${BLOCK}`, "Done. The brief is above."]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(result.outputMarkdown).toContain("Done. The brief is above.");
		expect(result.outputMarkdown).toContain(BLOCK);
		expect(result.outputMarkdown.trimEnd().endsWith(BLOCK)).toBe(true);
		expect(prompts).toHaveLength(1);
	});

	it("takes the last block when earlier messages have more than one", async () => {
		const first = '```takonaut-grill\n{"kind": "brief", "gaps": ["draft"]}\n```';
		script = [[first, `Fixed it.\n\n${BLOCK}`, "All done."]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(result.outputMarkdown.trimEnd().endsWith(BLOCK)).toBe(true);
	});

	it("does not take a block from an earlier turn of a warm session", async () => {
		earlier = [{ role: "user", content: [{ type: "text", text: "old turn" }] }, assistant(OLD_BLOCK)];
		script = [["I read the code. No block here."], [BLOCK]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(result.outputMarkdown).not.toContain('"kind": "round"');
		expect(prompts).toEqual([expect.any(String), GRILL_BLOCK_RETRY_PROMPT]);
		expect(result.outputMarkdown).toContain(BLOCK);
	});

	it("asks once more when no message has the block, and appends that block", async () => {
		script = [["The brief is ready."], [`Sure.\n\n${BLOCK}\n\nAnything else?`]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(prompts).toEqual([expect.any(String), GRILL_BLOCK_RETRY_PROMPT]);
		expect(GRILL_BLOCK_RETRY_PROMPT).toBe(
			"Your reply has no takonaut-grill block. Reply with only that block, in the form asked.",
		);
		expect(result.outputMarkdown.startsWith("The brief is ready.")).toBe(true);
		expect(result.outputMarkdown.trimEnd().endsWith(BLOCK)).toBe(true);
		expect(result.outputMarkdown).not.toContain("Anything else?");
	});

	it("asks only once: a retry without a block keeps the first answer", async () => {
		script = [["The brief is ready."], ["Still no block."], [BLOCK]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(prompts).toHaveLength(2);
		expect(result.outputMarkdown).toBe("The brief is ready.");
	});

	it("treats a cut-off block (no closing fence) as missing", async () => {
		script = [['Brief:\n\n```takonaut-grill\n{"kind": "brief", "gaps": ['], [BLOCK]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(prompts).toHaveLength(2);
		expect(result.outputMarkdown.trimEnd().endsWith(BLOCK)).toBe(true);
	});

	it("re-asks after a Markdown-only reply in the Agent's Required output form (prod 12/03)", async () => {
		const prose = "## Summary\n- Brief.\n\n## Evidence\n- a.py:1\n\n## Open questions\n- Q1 (depends on: none)";
		script = [[prose], [BLOCK]];
		const result = await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(prompts).toEqual([expect.any(String), GRILL_BLOCK_RETRY_PROMPT]);
		expect(result.outputMarkdown).toBe(`${prose}\n\n${BLOCK}`);
	});

	it("does the same for a round, round summary or clarify turn", async () => {
		const ROUND = '```takonaut-grill\n{"kind": "round", "questions": []}\n```';
		script = [[`Draft round.\n\n${ROUND}`, "The round is above."]];
		const result = await runPiAnalysis(planningClaim(ROUND_TURN), cwd);
		expect(prompts).toHaveLength(1);
		expect(result.outputMarkdown).toBe(`The round is above.\n\n${ROUND}`);
	});

	it("tells the Planner the block replaces the Required output", async () => {
		script = [[BLOCK]];
		await runPiAnalysis(planningClaim(BRIEF_TURN), cwd);
		expect(prompts[0]).toContain("OUTPUT FORM FOR THIS TURN");
		expect(prompts[0]).not.toContain("Respond in Markdown with your draft thinking");
	});

	it("does nothing for a planning turn that asks for no block", async () => {
		script = [["It checks the password."]];
		const result = await runPiAnalysis(planningClaim(CHAT_TURN), cwd);
		expect(prompts).toHaveLength(1);
		expect(result.outputMarkdown).toBe("It checks the password.");
		expect(prompts[0]).toContain("Respond in Markdown with your draft thinking");
		expect(prompts[0]).not.toContain("OUTPUT FORM FOR THIS TURN");
	});
});

describe("lastGrillBlock", () => {
	it("reads the forms Takonaut reads", () => {
		expect(lastGrillBlock('~~~takonaut-grill\n{"a": 1}\n~~~')).toBe('~~~takonaut-grill\n{"a": 1}\n~~~');
		expect(lastGrillBlock('```json takonaut-grill\r\n{"a": 1}\r\n```')).toContain('{"a": 1}');
		expect(lastGrillBlock('  ```takonaut-grill\n{"a": 1}```')).toBe('```takonaut-grill\n{"a": 1}```');
	});

	it("returns the last complete block, and null for none or a cut-off one", () => {
		expect(lastGrillBlock(`${OLD_BLOCK}\ntext\n${BLOCK}`)).toBe(BLOCK);
		expect(lastGrillBlock("```json\n{}\n```")).toBeNull();
		expect(lastGrillBlock('```takonaut-grill\n{"a": [')).toBeNull();
	});

	it("needsGrillBlock is true only for an instruction that shows the block form", () => {
		expect(needsGrillBlock(BRIEF_TURN)).toBe(true);
		expect(needsGrillBlock(ROUND_TURN)).toBe(true);
		expect(needsGrillBlock(CHAT_TURN)).toBe(false);
		expect(needsGrillBlock("Mention takonaut-grill in passing.")).toBe(false);
	});
});
