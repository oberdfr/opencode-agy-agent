import { describe, expect, test } from "bun:test"
import { agyArgs, classifyAgyFailure, userMessage } from "../src/agy.ts"
import { instructionsFromSystem } from "../src/host.ts"
import { FALLBACK_MODELS, groupModels } from "../src/models.ts"
import { checkpoint, isPrefix, makeTitle } from "../src/prompt.ts"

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

  test("titles are local, short, and markdown-free", () => {
    const title = makeTitle([
      { role: "user", content: [{ type: "text", text: "## Fix the **login** flow\n\nIt fails on Safari." }] },
    ])
    expect(title).toBe("Fix the login flow It fails on Safari.")
  })

  test("checkpoint keeps recent transcript and truncates", () => {
    const prompt = [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "two" }] },
    ]
    const text = checkpoint(prompt as never, 1000)
    expect(text).toContain("User:\none")
    expect(text).toContain("Assistant:\ntwo")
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
