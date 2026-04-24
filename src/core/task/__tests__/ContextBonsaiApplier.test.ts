import type { ClineStorageMessage } from "@shared/messages/content"
import { after, afterEach, before, beforeEach, describe, it } from "mocha"
import "should"
import fs from "fs/promises"
import os from "os"
import path from "path"
import sinon from "sinon"
import { HostProvider } from "@/hosts/host-provider"
import { setVscodeHostProviderMock } from "@/test/host-provider-test-utils"
import { ContextBonsaiApplier, extractMessageText, readArchiveStore } from "../ContextBonsaiApplier"

/**
 * Unit tests for ContextBonsaiApplier — canonical prune/retrieve against an
 * in-memory MessageStateHandler double and a real temp storage dir.
 *
 * Scenarios cover:
 *   - E2E-01 contiguous prune success + placeholder in transcript
 *   - E2E-02 boundary ambiguity rejection (no mutation)
 *   - E2E-03 retrieve-by-anchor success restores original range
 *   - E2E-07 secret prune oracle — archived text is gone from active history
 */

type Role = "user" | "assistant"

function text(role: Role, t: string): ClineStorageMessage {
	return { role, content: [{ type: "text", text: t }] }
}

// Lightweight double for MessageStateHandler that only implements what the applier uses.
function makeMessageState(initial: ClineStorageMessage[]) {
	let history = [...initial]
	return {
		getApiConversationHistory: () => history,
		async overwriteApiConversationHistory(next: ClineStorageMessage[]) {
			history = [...next]
		},
		_peek: () => history,
	}
}

// Minimal ContextManager stub — the applier only calls triggerApplyStandardContextTruncationNoticeChange.
function makeContextManager() {
	const calls: unknown[] = []
	return {
		calls,
		async triggerApplyStandardContextTruncationNoticeChange(..._args: unknown[]) {
			calls.push(_args)
		},
	}
}

describe("ContextBonsaiApplier", () => {
	let tmpRoot: string

	before(async () => {
		tmpRoot = path.join(os.tmpdir(), `cb-applier-${Date.now()}-${Math.random().toString(36).slice(2)}`)
		await fs.mkdir(tmpRoot, { recursive: true })
		setVscodeHostProviderMock({ globalStorageFsPath: tmpRoot })
	})

	after(async () => {
		HostProvider.reset()
		await fs.rm(tmpRoot, { recursive: true, force: true })
	})

	let sandbox: sinon.SinonSandbox
	beforeEach(() => {
		sandbox = sinon.createSandbox()
	})
	afterEach(() => {
		sandbox.restore()
	})

	function buildApplier(taskId: string, history: ClineStorageMessage[]) {
		const ms = makeMessageState(history)
		const cm = makeContextManager()
		let deletedRange: [number, number] | undefined
		const applier = new ContextBonsaiApplier({
			taskId,
			messageState: ms as any,
			contextManager: cm as any,
			getDeletedRange: () => deletedRange,
			setDeletedRange: (r) => {
				deletedRange = r
			},
			getCurrentStep: () => 1,
		})
		return { applier, ms, cm, getDeletedRange: () => deletedRange }
	}

	describe("prune", () => {
		it("E2E-01: archives a contiguous range, leaves a placeholder, and persists the archive", async () => {
			const taskId = `t1-${Date.now()}`
			const history: ClineStorageMessage[] = [
				text("user", "Kickoff: start auth work"),
				text("assistant", "Sure, I'll explore oauth endpoints"),
				text("user", "Here is redirect detail"),
				text("assistant", "Tests passing; done with auth."),
				text("user", "Now let's move to billing"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: "start auth work",
				to_pattern: "done with auth",
				summary: "Discussed auth end-to-end",
				index_terms: ["auth", "oauth"],
			})

			res.ok.should.be.true()
			if (!res.ok) return

			const next = ms._peek()
			// anchor..end (0..3) becomes a single placeholder + original msg 4.
			next.should.have.length(2)
			const placeholderText = extractMessageText(next[0])
			placeholderText.should.match(/\[PRUNED: cb-/)
			placeholderText.should.containEql("Summary: Discussed auth end-to-end")
			placeholderText.should.containEql("Index: auth, oauth")
			next[1].content.should.deepEqual([{ type: "text", text: "Now let's move to billing" }])

			const store = await readArchiveStore(taskId)
			Object.keys(store.archives).length.should.equal(1)
			const rec = Object.values(store.archives)[0]
			rec.archivedMessages.should.have.length(4)
		})

		it("E2E-02: rejects ambiguous from_pattern without mutating history", async () => {
			const taskId = `t2-${Date.now()}`
			const history: ClineStorageMessage[] = [
				text("user", "topic alpha one"),
				text("assistant", "topic alpha two"),
				text("user", "unrelated"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: "topic alpha",
				to_pattern: "unrelated",
				summary: "s",
				index_terms: ["x"],
			})

			res.ok.should.be.false()
			if (res.ok) return
			res.error.code.should.equal("pattern_ambiguous")
			ms._peek().should.have.length(3)

			const store = await readArchiveStore(taskId)
			Object.keys(store.archives).length.should.equal(0)
		})

		it("rejects prune with empty summary pre-resolution", async () => {
			const taskId = `t3-${Date.now()}`
			const { applier } = buildApplier(taskId, [text("user", "a"), text("assistant", "b")])
			const res = await applier.prune({
				from_pattern: "a",
				to_pattern: "b",
				summary: "   ",
				index_terms: ["x"],
			})
			res.ok.should.be.false()
			if (res.ok) return
			res.error.code.should.equal("summary_empty")
		})
	})

	describe("retrieve", () => {
		it("E2E-03: restores archived range and removes the placeholder", async () => {
			const taskId = `t4-${Date.now()}`
			const history: ClineStorageMessage[] = [
				text("user", "block A start"),
				text("assistant", "block A body"),
				text("user", "block A end"),
				text("assistant", "post-block"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const pruneRes = await applier.prune({
				from_pattern: "block A start",
				to_pattern: "block A end",
				summary: "archived A",
				index_terms: ["a"],
			})
			pruneRes.ok.should.be.true()
			if (!pruneRes.ok) return
			const anchorId = pruneRes.value.archive.anchorId

			// Different step → bypass same-step guard.
			const step = 2
			;(applier as any).deps.getCurrentStep = () => step

			const r = await applier.retrieve({ anchor_id: anchorId })
			r.ok.should.be.true()
			if (!r.ok) return

			const restored = ms._peek()
			restored.should.have.length(4)
			extractMessageText(restored[0]).should.equal("block A start")
			extractMessageText(restored[2]).should.equal("block A end")

			const store = await readArchiveStore(taskId)
			Object.keys(store.archives).length.should.equal(0)
		})

		it("rejects retrieve with unknown anchor", async () => {
			const taskId = `t5-${Date.now()}`
			const { applier } = buildApplier(taskId, [text("user", "a"), text("assistant", "b")])
			const r = await applier.retrieve({ anchor_id: "cb-nope-1" })
			r.ok.should.be.false()
			if (r.ok) return
			r.error.code.should.equal("anchor_unknown")
		})

		it("rejects same-step retrieve", async () => {
			const taskId = `t6-${Date.now()}`
			const history: ClineStorageMessage[] = [
				text("user", "seed step"),
				text("assistant", "reply step"),
				text("user", "followup step"),
			]
			const { applier } = buildApplier(taskId, history)
			const pruneRes = await applier.prune({
				from_pattern: "seed step",
				to_pattern: "reply step",
				summary: "s",
				index_terms: ["x"],
			})
			pruneRes.ok.should.be.true()
			if (!pruneRes.ok) return
			// Same step (1) as archive creation → reject.
			const r = await applier.retrieve({ anchor_id: pruneRes.value.archive.anchorId })
			r.ok.should.be.false()
			if (r.ok) return
			r.error.code.should.equal("retrieve_same_step")
		})
	})

	describe("secret prune oracle", () => {
		it("E2E-07: pruned secret text is removed from active api history", async () => {
			const taskId = `t7-${Date.now()}`
			const SECRET = "NEVER_SHARE_THIS_TOKEN_9271"
			const history: ClineStorageMessage[] = [
				text("user", `Seed the session: the token is ${SECRET}`),
				text("assistant", "Acknowledged the token exists"),
				text("user", "That's enough about the token"),
				text("assistant", "Understood, moving on"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: "Seed the session",
				to_pattern: "enough about the token",
				summary: "Discussed the token and agreed to stop referring to it.",
				index_terms: ["token", "secret"],
			})
			res.ok.should.be.true()

			const after = ms._peek()
			const fullText = after.map(extractMessageText).join("\n")
			fullText.should.not.match(new RegExp(SECRET))
			// Placeholder must be present.
			fullText.should.match(/\[PRUNED: cb-/)
		})
	})
})
