import { ClineDefaultTool } from "@/shared/tools"
import type { PromptVariant } from "../types"

/**
 * Internal system-prompt guidance for Context Bonsai.
 *
 * Shared spec §1 (System Guidance) MUST: the model must be told that
 * `context-bonsai-prune` and `context-bonsai-retrieve` exist, how to
 * prioritize prune candidates, that pruning is non-destructive and
 * retrieval remains available, and which content is protected by default.
 *
 * This is NOT a standard `componentOrder` entry; rather, `PromptBuilder`
 * appends the output of this function to the final assembled prompt when the
 * variant registers either bonsai tool. That lets the guidance reach every
 * variant (generic + 11 production families) without touching 12 variant
 * templates or adding a new placeholder.
 *
 * Emits an empty string when the variant does not expose the bonsai tools
 * so that variants explicitly opting out (none do in v1) continue to render
 * exactly as before.
 */
const BONSAI_GUIDANCE_TEXT = `CONTEXT BONSAI

You have two tools for managing long-running context without waiting for the host to auto-compact: \`context-bonsai-prune\` and \`context-bonsai-retrieve\`.

- Pruning is non-destructive. Archived ranges are persisted and can be restored verbatim with \`context-bonsai-retrieve\` using the anchor id returned by the prune call.
- One prune call archives one contiguous range. Select the range with \`from_pattern\` and \`to_pattern\` — short, unambiguous substrings from the first and last messages you want archived.
- Prefer older, completed, contiguous blocks first: finished tool chatter, resolved sub-tasks, superseded design discussions.
- Do NOT prune protected content: the system/developer operational rules, the overarching session goal, unresolved task instructions, unmet acceptance criteria, or active validation or fix-loop context.
- Do NOT cut a range through an incomplete tool-call pair or across an already-pruned range; the tool will reject boundaries that would.
- \`summary\` and \`index_terms\` are what you see in the placeholder after pruning — make both concrete enough that later you (or a reader of the transcript) can decide whether to retrieve.
- Do not expose your internal ranking of prune candidates before executing the prune. Pick one, execute, move on.
- You will see a periodic in-band context-usage gauge. When the gauge indicates pressure, act on it rather than waiting for the host to compact the conversation.`

export function getBonsaiGuidanceSection(variant: PromptVariant): string {
	const tools = variant.tools ?? []
	const hasBonsai =
		tools.includes(ClineDefaultTool.CONTEXT_BONSAI_PRUNE) || tools.includes(ClineDefaultTool.CONTEXT_BONSAI_RETRIEVE)
	if (!hasBonsai) {
		return ""
	}
	return BONSAI_GUIDANCE_TEXT
}
