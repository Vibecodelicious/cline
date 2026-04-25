import type { Anthropic } from "@anthropic-ai/sdk"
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

// Minimal ContextManager stub — the applier only calls resetContextHistoryUpdates.
function makeContextManager() {
	const calls: unknown[] = []
	return {
		calls,
		async resetContextHistoryUpdates(..._args: unknown[]) {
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

	describe("extractMessageText (tool_use rendering)", () => {
		it("renders a tool_use block with name and stable-serialized input", () => {
			const msg: ClineStorageMessage = {
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "tu_1",
						name: "read_file",
						input: { path: "/etc/hosts" },
					},
				],
			}
			extractMessageText(msg).should.equal('[tool_use:read_file {"path":"/etc/hosts"}]')
		})

		it("yields identical output for input objects built with reversed key insertion order", () => {
			const inputA: Record<string, unknown> = {}
			inputA.path = "/etc/hosts"
			inputA.options = { recursive: true, ignore: "node_modules" }

			const inputB: Record<string, unknown> = {}
			inputB.options = { ignore: "node_modules", recursive: true }
			inputB.path = "/etc/hosts"

			const msgA: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "tu_a", name: "read_file", input: inputA }],
			}
			const msgB: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "tu_b", name: "read_file", input: inputB }],
			}

			extractMessageText(msgA).should.equal(extractMessageText(msgB))
		})

		it("renders empty / null / undefined input sensibly", () => {
			const empty: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "tu_e", name: "no_args", input: {} }],
			}
			extractMessageText(empty).should.equal("[tool_use:no_args {}]")

			const nullInput: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "tu_n", name: "no_args", input: null as unknown as object }],
			}
			extractMessageText(nullInput).should.equal("[tool_use:no_args null]")

			// Top-level undefined falls back to 'null' per stableSerialize.
			const undefInput: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "tool_use", id: "tu_u", name: "no_args", input: undefined as unknown as object }],
			}
			extractMessageText(undefInput).should.equal("[tool_use:no_args null]")
		})

		it("renders an image block inside tool_result.content with a stable token", () => {
			// Browser-tool / MCP shape: tool_result whose content array carries text + image.
			const msg: ClineStorageMessage = {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tu_browser_1",
						content: [
							{ type: "text", text: "Browser navigation complete." },
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: "iVBORw0KGgo-fake-screenshot-bytes",
								},
							},
						],
					},
				],
			}
			const out = extractMessageText(msg)
			out.should.containEql("Browser navigation complete.")
			out.should.containEql("[image:image/png base64]")
			// The huge base64 payload must NOT appear in the searchable corpus.
			out.should.not.match(/iVBORw0KGgo-fake-screenshot-bytes/)
		})

		it("renders a top-level image block with a stable token", () => {
			const msg: ClineStorageMessage = {
				role: "user",
				content: [
					{
						type: "image",
						source: {
							type: "base64",
							media_type: "image/jpeg",
							data: "topleveljpegdata",
						},
					},
				],
			}
			extractMessageText(msg).should.equal("[image:image/jpeg base64]")
		})

		it("contributes thinking-block text to the search corpus", () => {
			const msg: ClineStorageMessage = {
				role: "assistant",
				content: [
					{
						type: "thinking",
						signature: "sig-abc",
						thinking: "I should examine the auth flow before answering.",
					} as Anthropic.ThinkingBlockParam,
				],
			}
			extractMessageText(msg).should.equal("I should examine the auth flow before answering.")
		})

		it("emits a stable token for redacted_thinking blocks", () => {
			const msg: ClineStorageMessage = {
				role: "assistant",
				content: [
					{
						type: "redacted_thinking",
						data: "opaque-base64-payload-not-for-matching",
					} as Anthropic.RedactedThinkingBlockParam,
				],
			}
			extractMessageText(msg).should.equal("[redacted_thinking]")
		})

		it("renders a top-level document block with its title", () => {
			const titled: ClineStorageMessage = {
				role: "user",
				content: [
					{
						type: "document",
						title: "Q3 Architecture Brief",
						source: {
							type: "text",
							media_type: "text/plain",
							data: "doc body",
						},
					} as unknown as Anthropic.DocumentBlockParam,
				],
			}
			extractMessageText(titled).should.equal("[document:Q3 Architecture Brief]")

			const untitled: ClineStorageMessage = {
				role: "user",
				content: [
					{
						type: "document",
						source: {
							type: "text",
							media_type: "text/plain",
							data: "doc body",
						},
					} as unknown as Anthropic.DocumentBlockParam,
				],
			}
			extractMessageText(untitled).should.equal("[document:untitled]")
		})

		it("forward-compat: unknown future block types render as [block:<type>] rather than empty", () => {
			const msg: ClineStorageMessage = {
				role: "assistant",
				content: [{ type: "future_block_type", x: 1 } as unknown as Anthropic.ContentBlockParam],
			}
			extractMessageText(msg).should.equal("[block:future_block_type]")

			// Truly typeless blocks fall through to "unknown" rather than empty.
			const typeless: ClineStorageMessage = {
				role: "assistant",
				content: [{ x: 1 } as unknown as Anthropic.ContentBlockParam],
			}
			extractMessageText(typeless).should.equal("[block:unknown]")
		})

		it("E2E: to_pattern matching an image media_type inside tool_result resolves the boundary", async () => {
			const taskId = `t-image-${Date.now()}`
			// The to_pattern targets an image media_type that lives ONLY inside a
			// tool_result.content image block — exercising the new image-rendering branch.
			// The tool_result is the trailing user message in the range, which is a
			// legal range-end (the prior assistant tool_use's pair is resolved by it).
			const history: ClineStorageMessage[] = [
				text("user", "Take a screenshot of the homepage"),
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Capturing the page now." },
						{
							type: "tool_use",
							id: "tu_browser_2",
							name: "browser_action",
							input: { action: "screenshot" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tu_browser_2",
							content: [
								{ type: "text", text: "Screenshot captured." },
								{
									type: "image",
									source: {
										type: "base64",
										media_type: "image/png",
										data: "iVBORw0KGgo-fake-screenshot-bytes",
									},
								},
							],
						},
					],
				},
				text("assistant", "Done with screenshot."),
				text("user", "Now check the console logs"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: "Take a screenshot of the homepage",
				to_pattern: "image/png",
				summary: "Captured homepage screenshot",
				index_terms: ["screenshot", "browser"],
			})

			res.ok.should.be.true()
			if (!res.ok) return

			const next = ms._peek()
			// from_pattern resolves to user msg at idx 0, to_pattern matches the
			// rendered "[image:image/png base64]" token in the user(tool_result) at idx 2.
			// Pre-prune length 5; post-prune is placeholder + original[3..4] = 3.
			next.should.have.length(3)
			extractMessageText(next[0]).should.match(/\[PRUNED: cb-/)
			extractMessageText(next[1]).should.equal("Done with screenshot.")
		})

		it("E2E: from_pattern matching top-level thinking text resolves the boundary", async () => {
			const taskId = `t-thinking-${Date.now()}`
			const REASONING = "considering the oauth redirect chain in detail"
			const history: ClineStorageMessage[] = [
				text("user", "Help me with the auth flow"),
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							signature: "sig-xyz",
							thinking: `Step 1: ${REASONING}.`,
						} as Anthropic.ThinkingBlockParam,
						{ type: "text", text: "Let me look at the redirect setup." },
					],
				},
				text("user", "Sounds good"),
				text("assistant", "Auth flow understood."),
				text("user", "Move on to billing"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: REASONING,
				to_pattern: "Auth flow understood",
				summary: "Reasoned through the auth redirect chain",
				index_terms: ["auth", "thinking"],
			})

			res.ok.should.be.true()
			if (!res.ok) return

			const next = ms._peek()
			// from_pattern resolves to assistant(thinking) at idx 1, to_pattern at idx 3.
			// Pre-prune length 5; post-prune is original[0] + placeholder + original[4] = 3.
			next.should.have.length(3)
			extractMessageText(next[1]).should.match(/\[PRUNED: cb-/)
		})

		it("E2E: from_pattern matching a string nested inside tool_use input resolves the boundary", async () => {
			const taskId = `t-tooluse-${Date.now()}`
			// The pattern targets a value that lives ONLY inside the tool_use input
			// (not in any plain-text message), exercising the new corpus inclusion.
			const history: ClineStorageMessage[] = [
				text("user", "Kickoff request"),
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Reading config now." },
						{
							type: "tool_use",
							id: "tu_read_1",
							name: "read_file",
							input: { path: "/var/log/secret-only-here.log" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tu_read_1",
							content: "log line one",
						},
					],
				},
				text("assistant", "Done with the read."),
				text("user", "Now move on to the next thing"),
			]
			const { applier, ms } = buildApplier(taskId, history)

			const res = await applier.prune({
				from_pattern: "/var/log/secret-only-here.log",
				to_pattern: "Done with the read",
				summary: "Inspected log file",
				index_terms: ["log", "read"],
			})

			res.ok.should.be.true()
			if (!res.ok) return

			// Range was assistant(tool_use) -> user(tool_result) -> assistant(done) = 3 msgs.
			// Pre-prune length 5; post-prune is original[0] + placeholder + original[4] = 3.
			const next = ms._peek()
			next.should.have.length(3)
			extractMessageText(next[0]).should.equal("Kickoff request")
			extractMessageText(next[1]).should.match(/\[PRUNED: cb-/)
			extractMessageText(next[2]).should.equal("Now move on to the next thing")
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
