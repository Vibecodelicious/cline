import { ModelFamily } from "@/shared/prompts"
import { ClineDefaultTool } from "@/shared/tools"
import type { ClineToolSpec } from "../spec"

const id = ClineDefaultTool.CONTEXT_BONSAI_PRUNE

const GENERIC: ClineToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "context-bonsai-prune",
	description:
		"Archive a contiguous range of conversation history between two pattern-matched boundaries. " +
		"Pruning is non-destructive — the archived content remains recoverable via context-bonsai-retrieve. " +
		"One call archives one contiguous range. The range must not cut through an incomplete tool-call pair, " +
		"must not start or end inside an already-pruned range, and both patterns must resolve to exactly one message each. " +
		"Prefer older completed contiguous blocks first. Do not expose your internal ranking before executing the prune.",
	parameters: [
		{
			name: "from_pattern",
			required: true,
			instruction:
				"Substring that uniquely identifies the FIRST message of the range to archive. Must match exactly one message.",
			usage: "User asked about the auth flow on Tuesday",
		},
		{
			name: "to_pattern",
			required: true,
			instruction:
				"Substring that uniquely identifies the LAST message of the range to archive. Must match exactly one message.",
			usage: "Tests passing; closing the auth discussion",
		},
		{
			name: "summary",
			required: true,
			instruction:
				"One-paragraph model-authored summary of the archived range, used in the placeholder so you can still reason about what was pruned.",
			usage: "Discussed OAuth redirect handling; wrote 3 tests; agreed to defer refresh-token work.",
		},
		{
			name: "index_terms",
			required: true,
			type: "array",
			items: { type: "string" },
			instruction:
				'Array of short index terms used as a retrieval hint. Must contain at least one non-empty string. Accepted as a JSON array (e.g. ["oauth", "tests"]) or a comma-separated list.',
			usage: '["oauth", "redirect", "tests"]',
		},
		{
			name: "reason",
			required: false,
			instruction: "Optional short reason for the prune (e.g. drift, completed sub-task).",
			usage: "Completed sub-task; no longer needed in active context.",
		},
	],
}

export const context_bonsai_prune_variants = [GENERIC]
