import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import { ClineDefaultTool } from "@/shared/tools"
import { ContextBonsaiApplier } from "../../ContextBonsaiApplier"
import type { ToolResponse } from "../../index"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"

/**
 * Native handler for `context-bonsai-retrieve`.
 *
 * Delegates to `ContextBonsaiApplier.retrieve(...)` — all guards (anchor
 * existence, same-step retrieve) and canonical history splicing live there.
 */
export class ContextBonsaiRetrieveHandler implements IToolHandler {
	readonly name = ClineDefaultTool.CONTEXT_BONSAI_RETRIEVE

	getDescription(block: ToolUse): string {
		return `[${block.name}]`
	}

	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		const anchor_id = block.params.anchor_id

		const applier = new ContextBonsaiApplier({
			taskId: config.taskId,
			messageState: config.messageState,
			contextManager: config.services.contextManager,
			getDeletedRange: () => config.taskState.conversationHistoryDeletedRange,
			setDeletedRange: (r) => {
				config.taskState.conversationHistoryDeletedRange = r
			},
			// See ContextBonsaiPruneHandler — apiRequestCount is the per-turn step
			// counter used by the same-step retrieve guard.
			getCurrentStep: () => config.taskState.apiRequestCount,
		})

		const result = await applier.retrieve({ anchor_id })
		if (!result.ok) {
			config.taskState.consecutiveMistakeCount++
			return formatResponse.toolError(`context-bonsai-retrieve failed (${result.error.code}): ${result.error.message}`)
		}

		config.taskState.consecutiveMistakeCount = 0
		const v = result.value
		return formatResponse.toolResult(
			`Restored archived range ${v.archive.anchorId} → ${v.archive.rangeEndId} ` +
				`(messages ${v.restoredRange.startIndex}-${v.restoredRange.endIndex}).`,
		)
	}
}
