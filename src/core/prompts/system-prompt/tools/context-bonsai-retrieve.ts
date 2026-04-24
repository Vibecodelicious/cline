import { ModelFamily } from "@/shared/prompts"
import { ClineDefaultTool } from "@/shared/tools"
import type { ClineToolSpec } from "../spec"

const id = ClineDefaultTool.CONTEXT_BONSAI_RETRIEVE

const GENERIC: ClineToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "context-bonsai-retrieve",
	description:
		"Restore a previously archived conversation range back into the active transcript by its anchor id. " +
		"The placeholder disappears and the original messages become visible again. " +
		"If the archive was created in the current step, retrieval is rejected deterministically.",
	parameters: [
		{
			name: "anchor_id",
			required: true,
			instruction:
				"The anchor id from the placeholder you want to restore (the first identifier in the [PRUNED: <anchor-id> to <range-end-id>] line).",
			usage: "cb-abcdef12-3",
		},
	],
}

export const context_bonsai_retrieve_variants = [GENERIC]
