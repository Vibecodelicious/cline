import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import { ClineDefaultTool } from "@/shared/tools"
import { ContextBonsaiApplier } from "../../ContextBonsaiApplier"
import type { ToolResponse } from "../../index"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"

/**
 * Native handler for `context-bonsai-prune`.
 *
 * The prune behavioral contract is owned by `ContextBonsaiApplier`; this handler
 * is a thin adapter that:
 *   1. Parses block params (patterns, summary, index_terms as JSON array, reason).
 *   2. Delegates to the applier, which enforces guards + mutates canonical history.
 *   3. Renders deterministic success / failure text for the model.
 */
export class ContextBonsaiPruneHandler implements IToolHandler {
	readonly name = ClineDefaultTool.CONTEXT_BONSAI_PRUNE

	getDescription(block: ToolUse): string {
		return `[${block.name}]`
	}

	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		const from_pattern = block.params.from_pattern
		const to_pattern = block.params.to_pattern
		const summary = block.params.summary
		const rawIndexTerms = block.params.index_terms
		const reason = block.params.reason

		// index_terms comes through as either a JSON array string or a comma-separated list.
		// Accept both shapes to match how Cline-style XML tool blocks deliver arrays.
		const index_terms = parseIndexTerms(rawIndexTerms)

		const applier = new ContextBonsaiApplier({
			taskId: config.taskId,
			messageState: config.messageState,
			contextManager: config.services.contextManager,
			getDeletedRange: () => config.taskState.conversationHistoryDeletedRange,
			setDeletedRange: (r) => {
				config.taskState.conversationHistoryDeletedRange = r
			},
			// Use the existing per-turn API-request counter as the bonsai step.
			// Each model turn increments `apiRequestCount` exactly once (see
			// Task.attemptApiRequest), which is the right granularity for the
			// same-step retrieve guard: a prune and a retrieve inside the SAME
			// model response share an `apiRequestCount`, whereas a retrieve in
			// a later turn sees a higher value.
			getCurrentStep: () => config.taskState.apiRequestCount,
		})

		const result = await applier.prune({
			from_pattern,
			to_pattern,
			summary,
			index_terms,
			reason,
		})

		if (!result.ok) {
			config.taskState.consecutiveMistakeCount++
			return formatResponse.toolError(`context-bonsai-prune failed (${result.error.code}): ${result.error.message}`)
		}

		config.taskState.consecutiveMistakeCount = 0
		const v = result.value
		return formatResponse.toolResult(
			`Archived range ${v.archive.anchorId} → ${v.archive.rangeEndId} ` +
				`(messages ${v.archivedRange.startIndex}-${v.archivedRange.endIndex}).\n\n` +
				`Placeholder now in transcript:\n${v.placeholderText}`,
		)
	}
}

function parseIndexTerms(raw: unknown): string[] | undefined {
	if (raw === undefined || raw === null) return undefined
	if (Array.isArray(raw)) return raw as string[]
	if (typeof raw !== "string") return undefined
	const trimmed = raw.trim()
	if (trimmed.length === 0) return []
	// JSON array form
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed)
			return Array.isArray(parsed) ? parsed : undefined
		} catch {
			// fall through to comma split
		}
	}
	return trimmed
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0)
}
