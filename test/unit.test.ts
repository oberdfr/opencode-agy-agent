import { describe, expect, test } from "bun:test"
import { agyArgs, classifyAgyFailure, userMessage } from "../src/agy.ts"
import { instructionsFromSystem, toolCatalog } from "../src/host.ts"
import { FALLBACK_MODELS, groupModels } from "../src/models.ts"
import { checkpoint, isPrefix } from "../src/prompt.ts"
import { accountAvailable, parseQuota, parseResetDelay } from "../src/accounts-core.mjs"

describe("model catalog", () => {
  test("groups effort slugs into variants", () => {
    const models = groupModels(FALLBACK_MODELS)
    const hydrogen = models.find((model) => model.id === "gemini-4-hydrogen")
    expect(hydrogen).toBeDefined()
    expect(hydrogen!.modelID).toBe("gemini-4-hydrogen-high")
    expect(hydrogen!.variants.map((variant) => variant.id)).toEqual(["low", "medium", "high", "xhigh"])
    expect(hydrogen!.name).toBe("Gemini 4 Hydrogen")

    const flash = models.find((model) => model.id === "gemini-3.8-flash")
    expect(flash!.variants.map((variant) => variant.modelID)).toEqual([
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-high",
    ])
  })

  test("keeps a lone effort slug as its own model", () => {
    const models = groupModels([{ id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }])
    expect(models).toHaveLength(1)
    expect(models[0].id).toBe("gpt-oss-120b-medium")
    expect(models[0].variants).toEqual([])
  })

  test("keeps non-effort model slugs", () => {
    const models = groupModels([{ id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)" }])
    expect(models[0].id).toBe("claude-opus-4-6-thinking")
    expect(models[0].modelID).toBe("claude-opus-4-6-thinking")
  })
})

describe("agy launch", () => {
  test("builds stream-json args and only includes configured options", () => {
    const args = agyArgs({
      cwd: "/tmp/project",
      model: "gemini-3.8-flash-low",
      mode: "plan",
      conversation: "conv-1",
      settings: { permissions: { deny: ["command(*)"] } },
    })
    expect(args).toContain("--input-format")
    expect(args).toContain("stream-json")
    expect(args).toContain("--output-format")
    expect(args).toContain("--disable-slash-commands")
    expect(args).toContain("--model")
    expect(args).toContain("gemini-3.8-flash-low")
    expect(args).toContain("--mode")
    expect(args).toContain("plan")
    expect(args).toContain("--conversation")
    expect(args).toContain("conv-1")
    expect(args).toContain("--settings")
  })

  test("omits settings when empty", () => {
    const args = agyArgs({ cwd: "/tmp/project", settings: {} })
    expect(args).not.toContain("--settings")
    expect(args).not.toContain("--model")
    expect(args).not.toContain("--mode")
  })

  test("writes the documented user event", () => {
    const line = userMessage("hello")
    expect(JSON.parse(line)).toEqual({
      event: "user",
      message: { content: [{ type: "text", text: "hello" }] },
    })
  })
})

describe("failure classification", () => {
  test("recognizes auth, quota, model, and permission failures", () => {
    expect(classifyAgyFailure("authentication required").code).toBe("agy.auth")
    expect(classifyAgyFailure("quota exhausted").code).toBe("agy.quota")
    expect(classifyAgyFailure("unknown model selection").code).toBe("agy.model")
    expect(classifyAgyFailure("permission check failed for write_file").code).toBe("agy.permission")
  })
})

describe("prompt helpers", () => {
  test("prefix matching drives conversation reuse", () => {
    expect(isPrefix(["a"], ["a", "b"])).toBe(true)
    expect(isPrefix(["a", "b"], ["a"])).toBe(false)
    expect(isPrefix(["a"], ["b"])).toBe(false)
  })

  test("checkpoint replays the whole history without shortening anything", () => {
    const big = "x".repeat(120_000)
    const prompt = [
      { role: "system", content: "system prompt" },
      { role: "user", content: [{ type: "text", text: "first request" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "two" },
          { type: "tool-call", toolCallId: "call_1", toolName: "read", input: { path: "/a", note: big } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call_1", toolName: "read", output: { type: "text", value: big + "END" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "new request" }] },
    ]
    const text = checkpoint(prompt as never)
    expect(text).not.toContain("system prompt")
    expect(text).toContain("first request")
    expect(text).toContain('<tool_call name="read" id="call_1">')
    expect(text).toContain(big + "END")
    expect(text.length).toBeGreaterThan(240_000)
    // The new message comes after the history, not inside it.
    expect(text.indexOf("new request")).toBeGreaterThan(text.indexOf("</conversation_history>"))
  })

  test("tool catalog keeps full descriptions and schemas", () => {
    const description = "d".repeat(10_000) + " LAST"
    const properties = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`field${i}`, { type: "string", description: `f${i}` }]),
    )
    const text = toolCatalog([
      { type: "function", name: "edit", description, inputSchema: { type: "object", properties } },
    ] as never)
    expect(text).toContain(" LAST")
    expect(text).toContain('"field399"')
    expect(text).not.toContain("...")
  })

  test("quota output from agy /quota is parsed into windows", () => {
    const windows = parseQuota(
      "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-02T02:51:32Z\n" +
        "Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-11-25T17:49:13Z\nnoise\n",
    )
    expect(windows).toHaveLength(2)
    expect(windows[0]).toMatchObject({ group: "Gemini Models", kind: "weekly", remainingPercent: 100 })
    expect(windows[1]).toMatchObject({ kind: "5h", windowSeconds: 18_000, remainingPercent: 0 })
    expect(accountAvailable({ ok: true, windows, fetchedAt: 0 }, "gemini-4-neon-high", Date.parse("2026-11-25T12:00:00Z"))).toBe(true)
    expect(accountAvailable({ ok: true, windows, fetchedAt: 0 }, "claude-opus-5-5-high", Date.parse("2026-11-25T12:00:00Z"))).toBe(false)
    // After the reset time the window no longer blocks the account.
    expect(accountAvailable({ ok: true, windows, fetchedAt: 0 }, "claude-opus-5-5-high", Date.parse("2026-11-26T00:00:00Z"))).toBe(true)
  })

  test("quota errors carry their reset delay", () => {
    expect(parseResetDelay("Individual quota reached. Please upgrade. Resets in 2h26m1s.")).toBe(
      (2 * 3600 + 26 * 60 + 1) * 1000,
    )
    expect(parseResetDelay("rate limited")).toBeUndefined()
    expect(classifyAgyFailure("Individual quota reached. Resets in 2h").code).toBe("agy.quota")
  })

  test("host instructions skip the base prompt and date/environment sources", () => {
    const text = instructionsFromSystem([
      { type: "text", text: "base prompt" },
      {
        type: "text",
        text: "ignored",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/date", text: "today" },
              { key: "core/environment", text: "env" },
              { key: "project/AGENTS.md", text: "Use tabs." },
            ],
          },
        },
      },
      { type: "text", text: "extra instructions" },
    ])
    expect(text).not.toContain("base prompt")
    expect(text).not.toContain("today")
    expect(text).not.toContain("env")
    expect(text).toContain("Use tabs.")
    expect(text).toContain("extra instructions")
  })
})
