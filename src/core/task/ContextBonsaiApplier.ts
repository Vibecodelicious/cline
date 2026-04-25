/**
 * ContextBonsaiApplier — canonical prune/retrieve helper for Cline Context Bonsai.
 *
 * Narrow core seam called by both:
 *   - native `context-bonsai-prune` / `context-bonsai-retrieve` tool handlers
 *   - the summarize / precompact flow (future bonsai-aware summaries)
 *
 * Responsibilities (from the cline-context-bonsai-spec):
 *   1. Apply prune to the canonical API conversation history via
 *      `MessageStateHandler.overwriteApiConversationHistory(...)`.
 *   2. Persist the archived conversation payload + metadata into a dedicated
 *      task-directory sidecar file (`context_bonsai_archives.json`) so retrieve
 *      can restore the range even after resume/reload.
 *   3. Reset / realign `conversationHistoryDeletedRange` and invoke the
 *      existing ContextManager standard truncation notice so `context_history.json`
 *      stays consistent with the new canonical history.
 *   4. On retrieve, splice the archived messages back into the canonical history
 *      at the anchor index (placeholder is removed).
 *   5. Enforce the shared-spec guards (pattern resolution, boundaries, same-step).
 *
 * Pure-logic pieces come from the `cline-context-bonsai` side repo:
 *   - `renderPlaceholderText` — canonical placeholder shape
 *   - `validatePruneInputs`, `resolvePattern`, `validatePruneRange`
 *   - `validateRetrieveInputs`, `checkSameStepGuard`
 *   - `ArchiveRecord`, `ArchiveStoreFile`, `emptyArchiveStore`
 */

import type { Anthropic } from "@anthropic-ai/sdk"
import type { ClineStorageMessage } from "@shared/messages/content"
import {
	type ArchiveRecord,
	type ArchiveStoreFile,
	checkSameStepGuard,
	emptyArchiveStore,
	type GuardError,
	isPruneToolUseInContent,
	renderPlaceholderText,
	resolvePattern,
	stableSerialize,
	validatePruneInputs,
	validatePruneRange,
	validateRetrieveInputs,
} from "cline-context-bonsai"
import fs from "fs/promises"
import * as path from "path"
import { fileExistsAtPath } from "@/utils/fs"
import type { ContextManager } from "../context/context-management/ContextManager"
import { ensureTaskDirectoryExists, GlobalFileNames } from "../storage/disk"
import type { MessageStateHandler } from "./message-state"

export interface ContextBonsaiDependencies {
	taskId: string
	messageState: MessageStateHandler
	contextManager: ContextManager
	/**
	 * Current conversation-history deleted range. The applier will reset this
	 * to undefined after bonsai prune/retrieve because the canonical history is
	 * overwritten in full; existing cumulative-truncation state no longer applies.
	 */
	getDeletedRange: () => [number, number] | undefined
	setDeletedRange: (range: [number, number] | undefined) => void
	/**
	 * Optional step counter used by the same-step retrieve guard. If omitted,
	 * the guard is skipped (host hasn't plumbed steps yet).
	 */
	getCurrentStep?: () => number | undefined
}

export interface PruneToolInputs {
	from_pattern?: string
	to_pattern?: string
	summary?: string
	index_terms?: unknown
	reason?: string
}

export interface PruneOutcome {
	/** The created archive record, including anchor id the model can retrieve by. */
	archive: ArchiveRecord<ClineStorageMessage>
	/** Model-visible placeholder text that now stands in for the archived range. */
	placeholderText: string
	/** Absolute indices (pre-prune) of the archived range. */
	archivedRange: { startIndex: number; endIndex: number }
}

export interface RetrieveToolInputs {
	anchor_id?: string
}

export interface RetrieveOutcome {
	archive: ArchiveRecord<ClineStorageMessage>
	/** Absolute indices (post-retrieve) of the restored range. */
	restoredRange: { startIndex: number; endIndex: number }
}

export type ApplierResult<T> = { ok: true; value: T } | { ok: false; error: GuardError | { code: "io_error"; message: string } }

/* -------------------------------------------------------------------------
 *  Archive store IO
 * ------------------------------------------------------------------------- */

export async function readArchiveStore(taskId: string): Promise<ArchiveStoreFile<ClineStorageMessage>> {
	const taskDir = await ensureTaskDirectoryExists(taskId)
	const filePath = path.join(taskDir, GlobalFileNames.contextBonsaiArchives)
	if (!(await fileExistsAtPath(filePath))) {
		return emptyArchiveStore<ClineStorageMessage>()
	}
	try {
		const raw = await fs.readFile(filePath, "utf8")
		const parsed = JSON.parse(raw) as ArchiveStoreFile<ClineStorageMessage>
		if (parsed.version !== 1 || typeof parsed.nextAnchorOrdinal !== "number" || !parsed.archives) {
			return emptyArchiveStore<ClineStorageMessage>()
		}
		return parsed
	} catch {
		return emptyArchiveStore<ClineStorageMessage>()
	}
}

export async function writeArchiveStore(taskId: string, store: ArchiveStoreFile<ClineStorageMessage>): Promise<void> {
	const taskDir = await ensureTaskDirectoryExists(taskId)
	const filePath = path.join(taskDir, GlobalFileNames.contextBonsaiArchives)
	const tmp = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.json`
	await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8")
	await fs.rename(tmp, filePath)
}

/* -------------------------------------------------------------------------
 *  Adapters: Cline's message shape → pure-logic text + tool-boundary flags
 * ------------------------------------------------------------------------- */

/**
 * Render an `image` ContentBlock as a stable text token for pattern matching.
 *
 * The pinned Anthropic SDK only exposes a `base64` image source variant
 * (`messages.d.ts:120-131`); future SDK versions may add a `url` variant. We
 * emit the media type plus a `base64` marker so patterns can match on
 * `image/png` etc. without including the (huge, non-stable) base64 data.
 */
function renderImageBlock(block: Anthropic.ImageBlockParam): string {
	const source = block.source as { type?: string; media_type?: string }
	if (source && source.type === "base64" && source.media_type) {
		return `[image:${source.media_type} base64]`
	}
	return `[image:image]`
}

/** Extract a model-visible plain-text representation of a ClineStorageMessage. */
export function extractMessageText(msg: ClineStorageMessage): string {
	const content = msg.content
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	const parts: string[] = []
	for (const block of content) {
		const type = (block as { type?: string }).type
		if (type === "text") {
			parts.push((block as Anthropic.TextBlockParam).text)
		} else if (type === "tool_use") {
			const tu = block as Anthropic.ToolUseBlockParam
			parts.push(`[tool_use:${tu.name} ${stableSerialize(tu.input)}]`)
		} else if (type === "tool_result") {
			const rc = (block as Anthropic.ToolResultBlockParam).content
			if (typeof rc === "string") parts.push(rc)
			else if (Array.isArray(rc)) {
				for (const rb of rc) {
					const rbType = (rb as { type?: string }).type
					if (rbType === "text") {
						parts.push((rb as Anthropic.TextBlockParam).text)
					} else if (rbType === "image") {
						parts.push(renderImageBlock(rb as Anthropic.ImageBlockParam))
					}
				}
			}
		} else if (type === "image") {
			parts.push(renderImageBlock(block as Anthropic.ImageBlockParam))
		} else if (type === "thinking") {
			parts.push((block as Anthropic.ThinkingBlockParam).thinking)
		} else if (type === "redacted_thinking") {
			parts.push(`[redacted_thinking]`)
		} else if (type === "document") {
			const doc = block as Anthropic.DocumentBlockParam
			parts.push(`[document:${doc.title ?? "untitled"}]`)
		} else {
			// Forward-compat: never silently drop unknown block types so future
			// SDK additions remain matchable until explicit support is added.
			parts.push(`[block:${(block as { type?: string }).type ?? "unknown"}]`)
		}
	}
	return parts.join("\n")
}

/** True iff the message is a user message whose content contains a tool_result block. */
export function isToolContinuationMsg(msg: ClineStorageMessage): boolean {
	if (msg.role !== "user" || !Array.isArray(msg.content)) return false
	return msg.content.some((b) => (b as Anthropic.ToolResultBlockParam).type === "tool_result")
}

/**
 * True iff `msg` is an assistant message containing a tool_use and the very next
 * message does NOT include a matching tool_result block. The full slice is needed
 * so we can look ahead.
 */
export function isUnresolvedToolCallMsg(msgs: ClineStorageMessage[], index: number): boolean {
	const msg = msgs[index]
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false
	const toolUses = msg.content.filter(
		(b): b is Anthropic.ToolUseBlockParam => (b as Anthropic.ToolUseBlockParam).type === "tool_use",
	)
	if (toolUses.length === 0) return false
	const next = msgs[index + 1]
	if (!next || next.role !== "user" || !Array.isArray(next.content)) return true
	const openIds = new Set(toolUses.map((t) => t.id))
	for (const b of next.content) {
		const tr = b as Anthropic.ToolResultBlockParam
		if (tr.type === "tool_result" && openIds.has(tr.tool_use_id)) {
			openIds.delete(tr.tool_use_id)
		}
	}
	return openIds.size > 0
}

/* -------------------------------------------------------------------------
 *  Applier
 * ------------------------------------------------------------------------- */

export class ContextBonsaiApplier {
	constructor(private readonly deps: ContextBonsaiDependencies) {}

	/**
	 * Apply a prune. Atomic from the model-visible perspective: if any guard
	 * fails or IO fails before overwrite, nothing mutates.
	 */
	async prune(raw: PruneToolInputs): Promise<ApplierResult<PruneOutcome>> {
		const inputsRes = validatePruneInputs(raw)
		if (!inputsRes.ok) return { ok: false, error: inputsRes.error }
		const inputs = inputsRes.value

		const history = this.deps.messageState.getApiConversationHistory()
		// Cross-agent spec prune-wrapper filter (cb61f00, MUST): on ambiguity, exclude
		// prior failed-prune tool_use wrappers so retry patterns don't self-poison.
		const isPruneWrapper = (m: ClineStorageMessage) => isPruneToolUseInContent(m.content)
		const fromRes = resolvePattern(history, inputs.from_pattern, extractMessageText, "from_pattern", isPruneWrapper)
		if (!fromRes.ok) return { ok: false, error: fromRes.error }
		const toRes = resolvePattern(history, inputs.to_pattern, extractMessageText, "to_pattern", isPruneWrapper)
		if (!toRes.ok) return { ok: false, error: toRes.error }

		// Build archived-index set from existing archives to block overlap.
		const store = await readArchiveStore(this.deps.taskId)
		const archivedIndexSet = new Set<number>()
		for (const rec of Object.values(store.archives)) {
			for (let i = rec.anchor.indexInApiHistory; i <= rec.rangeEnd.indexInApiHistory; i++) {
				archivedIndexSet.add(i)
			}
		}

		const rangeRes = validatePruneRange({
			messages: history,
			startIndex: fromRes.value,
			endIndex: toRes.value,
			isToolContinuation: isToolContinuationMsg,
			isUnresolvedToolCall: (_m, i) => isUnresolvedToolCallMsg(history, i),
			archivedIndexSet,
		})
		if (!rangeRes.ok) return { ok: false, error: rangeRes.error }

		const { startIndex, endIndex } = rangeRes.value
		const archivedMessages = history.slice(startIndex, endIndex + 1)

		// Mint a new anchor id from the store ordinal.
		const ordinal = store.nextAnchorOrdinal + 1
		const shortTask = this.deps.taskId.slice(0, 8)
		const anchorId = `cb-${shortTask}-${ordinal}`
		const rangeEndId = `${anchorId}-end`

		const anchorMsg = history[startIndex]
		const endMsg = history[endIndex]
		const record: ArchiveRecord<ClineStorageMessage> = {
			anchorId,
			rangeEndId,
			summary: inputs.summary,
			indexTerms: inputs.index_terms,
			reason: inputs.reason,
			anchor: {
				indexInApiHistory: startIndex,
				role: anchorMsg.role,
				textHint: extractMessageText(anchorMsg).slice(0, 120),
			},
			rangeEnd: {
				indexInApiHistory: endIndex,
				role: endMsg.role,
				textHint: extractMessageText(endMsg).slice(0, 120),
			},
			archivedMessages,
			createdAt: new Date().toISOString(),
			createdAtStep: this.deps.getCurrentStep?.(),
		}

		// Build the rewritten canonical history: replace the anchor with a single
		// system-reminder-wrapped user message containing the placeholder, and drop
		// the follower messages through the range end.
		const placeholderText = renderPlaceholderText(record)
		const placeholderMessage: ClineStorageMessage = {
			role: "user",
			content: [
				{
					type: "text",
					text: `<system-reminder>\n${placeholderText}\n</system-reminder>`,
				},
			],
		}
		const rewritten: ClineStorageMessage[] = [
			...history.slice(0, startIndex),
			placeholderMessage,
			...history.slice(endIndex + 1),
		]

		// Persist archive first (IO that must not leave the transcript in an
		// inconsistent state with the store).
		const updatedStore: ArchiveStoreFile<ClineStorageMessage> = {
			version: 1,
			nextAnchorOrdinal: ordinal,
			archives: { ...store.archives, [anchorId]: record },
		}
		try {
			await writeArchiveStore(this.deps.taskId, updatedStore)
		} catch (err) {
			return {
				ok: false,
				error: { code: "io_error", message: `failed to persist archive: ${(err as Error).message}` },
			}
		}

		// Overwrite canonical history + reset cumulative-truncation state so
		// `conversationHistoryDeletedRange` does not double-apply.
		await this.deps.messageState.overwriteApiConversationHistory(rewritten)
		this.deps.setDeletedRange(undefined)

		// Reset persisted context-history update state so ContextManager doesn't
		// try to re-apply prior cumulative transformations on top of our new history.
		// Bonsai is NOT cumulative truncation: the standard truncation-notice path
		// writes "[Continue assisting the user!]" to index 0 and the truncation
		// notice to index 1, which would corrupt the rewritten placeholder.
		try {
			const taskDir = await ensureTaskDirectoryExists(this.deps.taskId)
			await this.deps.contextManager.resetContextHistoryUpdates(taskDir)
		} catch {
			// Non-fatal; the authoritative overwrite above already succeeded.
		}

		return {
			ok: true,
			value: {
				archive: record,
				placeholderText,
				archivedRange: { startIndex, endIndex },
			},
		}
	}

	/**
	 * Retrieve: splice the archived messages back into the canonical history in
	 * place of the placeholder. Same-step guard is enforced here.
	 */
	async retrieve(raw: RetrieveToolInputs): Promise<ApplierResult<RetrieveOutcome>> {
		const inputsRes = validateRetrieveInputs(raw)
		if (!inputsRes.ok) return { ok: false, error: inputsRes.error }

		const store = await readArchiveStore(this.deps.taskId)
		const record = store.archives[inputsRes.value.anchor_id]
		if (!record) {
			return {
				ok: false,
				error: { code: "anchor_unknown", message: `no archive found for anchor ${inputsRes.value.anchor_id}` },
			}
		}

		const stepGuard = checkSameStepGuard(record, this.deps.getCurrentStep?.())
		if (!stepGuard.ok) return { ok: false, error: stepGuard.error }

		// Find the placeholder in the current canonical history. It replaced a
		// single message at `anchor.indexInApiHistory` at archival time; subsequent
		// edits may have shifted indices. We locate it by anchor-id substring.
		const history = this.deps.messageState.getApiConversationHistory()
		const placeholderIdx = history.findIndex((m) => {
			const text = extractMessageText(m)
			return text.includes(`[PRUNED: ${record.anchorId} to ${record.rangeEndId}]`)
		})
		if (placeholderIdx === -1) {
			return {
				ok: false,
				error: { code: "anchor_unknown", message: `placeholder for ${record.anchorId} not present in transcript` },
			}
		}

		// Partial-failure recovery (archive store and canonical history out of sync)
		// is not in v1 scope. If the placeholder is present we splice; if it isn't,
		// we return anchor_unknown above. See story AC list.
		const rewritten: ClineStorageMessage[] = [
			...history.slice(0, placeholderIdx),
			...record.archivedMessages,
			...history.slice(placeholderIdx + 1),
		]

		// Archive write first, then history overwrite: if the history overwrite
		// fails after the store update, a subsequent retrieve sees anchor_unknown
		// (store cleaned, placeholder still in history). That surfaces the failure
		// to the model rather than silently succeeding on a mis-synced state.
		const { [record.anchorId]: _removed, ...remaining } = store.archives
		const updatedStore: ArchiveStoreFile<ClineStorageMessage> = {
			version: 1,
			nextAnchorOrdinal: store.nextAnchorOrdinal,
			archives: remaining,
		}
		try {
			await writeArchiveStore(this.deps.taskId, updatedStore)
		} catch (err) {
			return {
				ok: false,
				error: { code: "io_error", message: `failed to update archive store: ${(err as Error).message}` },
			}
		}

		await this.deps.messageState.overwriteApiConversationHistory(rewritten)
		this.deps.setDeletedRange(undefined)

		// See prune() for why we reset — NOT apply — context-history updates here.
		try {
			const taskDir = await ensureTaskDirectoryExists(this.deps.taskId)
			await this.deps.contextManager.resetContextHistoryUpdates(taskDir)
		} catch {
			// Non-fatal.
		}

		return {
			ok: true,
			value: {
				archive: record,
				restoredRange: {
					startIndex: placeholderIdx,
					endIndex: placeholderIdx + record.archivedMessages.length - 1,
				},
			},
		}
	}
}
