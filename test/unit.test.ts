import { describe, expect, test } from "bun:test"
import { agyArgs, buildAgyEnv, classifyAgyFailure, userMessage } from "../src/agy.ts"
import { cleanupAgentFiles, ensureAgentFile, instructionsFromSystem, toolCatalog } from "../src/host.ts"
import { FALLBACK_MODELS, groupModels } from "../src/models.ts"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkpoint, isPrefix, prepareCheckpoint } from "../src/prompt.ts"
import { accountAvailable, parseQuota, parseResetDelay } from "../src/accounts-core.mjs"
import { finalUsage } from "../src/session-manager.ts"

describe("model catalog", () => {
  test("groups effort slugs into variants", () => {
    const models = groupModels(FALLBACK_MODELS)
    const hydrogen = models.find((model) => model.id === "gemini-4-hydrogen")
    expect(hydrogen).toBeDefined()
    expect(hydrogen!.modelID).toBe("gemini-4-hydrogen-high")
    expect(hydrogen!.variants.map((variant) => variant.id)).toEqual(["low", "medium", "high", "xhigh"])
    expect(hydrogen!.name).toBe("Gemini 4 Hydrogen")

    const carbon = models.find((model) => model.id === "gemini-4-carbon")
    expect(carbon!.variants.map((variant) => variant.modelID)).toEqual([
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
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
  test("recognizes auth, quota, model, permission, verification, subscription, and corrupt-thinking failures", () => {
    expect(classifyAgyFailure("authentication required").code).toBe("agy.auth")
    expect(classifyAgyFailure("No browser is available here").code).toBe("agy.auth")
    expect(classifyAgyFailure("quota exhausted").code).toBe("agy.quota")
    expect(classifyAgyFailure("Error 429, Status: RESOURCE_EXHAUSTED").code).toBe("agy.quota")
    expect(classifyAgyFailure("Status: RESOURCE_EXHAUSTED").code).toBe("agy.quota")
    expect(classifyAgyFailure("reason:QUOTA_EXHAUSTED").code).toBe("agy.quota")
    expect(classifyAgyFailure("unknown model selection").code).toBe("agy.model")
    expect(classifyAgyFailure("permission check failed for write_file").code).toBe("agy.permission")
    expect(
      classifyAgyFailure("messages.4.content.0: Invalid `signature` in `thinking` block").code,
    ).toBe("agy.corrupt_conversation")
    expect(
      classifyAgyFailure("messages.2.content.1.thinking.signature: Field required").code,
    ).toBe("agy.corrupt_conversation")
    expect(
      classifyAgyFailure('conversation "4f4e6a4c" not found').code,
    ).toBe("agy.missing_conversation")
    expect(classifyAgyFailure("trajectory not found").code).toBe("agy.missing_conversation")
    const verify = classifyAgyFailure(
      'PERMISSION_DENIED: {"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/verify/123"}}]}}',
    )
    expect(verify.code).toBe("agy.verification")
    expect(verify.message).toContain("https://accounts.google.com/verify/123")
    expect(classifyAgyFailure("SUBSCRIPTION_REQUIRED").code).toBe("agy.subscription")
  })

  test("buildAgyEnv disables auto-update and strips conflicting Google env vars for isolated accounts", () => {
    const base = {
      PATH: "/usr/bin",
      GEMINI_API_KEY: "ambient-key",
      GOOGLE_API_KEY: "ambient-google",
      GEMINI_HOME: "/other/.gemini",
      CHROME_CRASHPAD_PIPE_NAME: "/tmp/crashpad",
    }
    const isolated = buildAgyEnv({ HOME: "/tmp/acct-1" }, base)
    expect(isolated.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    expect(isolated.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined()
    expect(isolated.GEMINI_API_KEY).toBeUndefined()
    expect(isolated.GOOGLE_API_KEY).toBeUndefined()
    expect(isolated.GEMINI_HOME).toBeUndefined()
    expect(isolated.HOME).toBe("/tmp/acct-1")

    const system = buildAgyEnv(undefined, base)
    expect(system.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    expect(system.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined()
    expect(system.GEMINI_API_KEY).toBe("ambient-key")

    // The system account uses a HOME wrapper only to isolate `.gemini/config`;
    // it keeps the caller's ambient auth and D-Bus keyring.
    const systemIsolated = buildAgyEnv({ HOME: "/tmp/system-home" }, base, false)
    expect(systemIsolated.GEMINI_API_KEY).toBe("ambient-key")
    expect(systemIsolated.HOME).toBe("/tmp/system-home")
  })

  test("agent files are written to the config directory agy actually reads", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "agy-config-"))
    const agent = await ensureAgentFile({
      sessionID: "ses-agent-dir",
      body: "You are a test agent.",
      isolated: true,
      tools: ["read_file"],
      configDir,
    })
    expect(agent.path.startsWith(join(configDir, "agents"))).toBe(true)
    const text = await readFile(agent.path, "utf8")
    expect(text).toContain("excludeDefaultComponents: true")
    expect(text).toContain('tools: ["read_file"]')
    expect(existsSync(agent.path)).toBe(true)
    await cleanupAgentFiles(0, () => false, configDir)
    expect(existsSync(agent.path)).toBe(false)
    await rm(configDir, { recursive: true, force: true })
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

  test("prepareCheckpoint stays under agy's per-message limit, keeps new message & recent turns, saves full transcript", async () => {
    const big = "x".repeat(80_000)
    const prompt = [
      {
        role: "user",
        content: [{ type: "text", text: "<conversation-checkpoint><summary>Key goal summary</summary><recent-context>" + big + "</recent-context></conversation-checkpoint>" }],
      },
      { role: "assistant", content: [{ type: "text", text: "middle verbose output " + big }] },
      { role: "assistant", content: [{ type: "text", text: "MOST_RECENT_ASSISTANT_REPLY" }] },
      { role: "user", content: [{ type: "text", text: "ACTUAL_NEW_USER_REQUEST" }] },
    ]
    const text = await prepareCheckpoint(prompt as never, "ses_test_spill", 10_000)
    expect(text.length).toBeLessThanOrEqual(10_000)
    expect(text).toContain("Key goal summary")
    expect(text).toContain("MOST_RECENT_ASSISTANT_REPLY")
    expect(text).toContain("ACTUAL_NEW_USER_REQUEST")
    expect(text.indexOf("ACTUAL_NEW_USER_REQUEST")).toBeGreaterThan(text.indexOf("</conversation_history>"))
    const pathMatch = /saved at ([^\s;]+)/.exec(text)
    expect(pathMatch).not.toBeNull()
    const saved = await readFile(pathMatch![1], "utf8")
    expect(saved).toContain("middle verbose output " + big)
    expect(saved).toContain("MOST_RECENT_ASSISTANT_REPLY")
  })

  test("prepareCheckpoint stages attached image files to disk with their paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-media-cp-"))
    const previous = process.env.AGY_AGENT_MEDIA_DIR
    process.env.AGY_AGENT_MEDIA_DIR = dir
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
      const prompt = [
        { role: "user", content: [{ type: "text", text: "earlier" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this screenshot" },
            {
              type: "file",
              data: pngBytes.toString("base64"),
              mediaType: "image/png",
              filename: "shot.png",
            },
          ],
        },
      ]
      const text = await prepareCheckpoint(prompt as never, "ses_media_cp")
      const match = /\[Attached image: ([^\]]+)\]/.exec(text)
      expect(match).not.toBeNull()
      expect(match![1].startsWith(dir)).toBe(true)
      const written = await readFile(match![1])
      expect(Buffer.compare(written, pngBytes)).toBe(0)
    } finally {
      if (previous === undefined) delete process.env.AGY_AGENT_MEDIA_DIR
      else process.env.AGY_AGENT_MEDIA_DIR = previous
    }
  })

  test("parseQuota ignores epoch-0 placeholder reset timestamps", () => {
    const windows = parseQuota("Claude and GPT models\tWeekly limit\t100%\t1970-01-01T00:00:00Z\nGemini Models\t5-hour limit\t95%\t2026-11-26T21:00:00Z\n")
    expect(windows[0].resetAt).toBeUndefined()
    expect(windows[1].resetAt).toBe(Date.parse("2026-11-26T21:00:00Z"))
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

  test("quota errors carry their reset delay (human, Go duration, retryDelay, and ISO timestamp)", () => {
    expect(parseResetDelay("Individual quota reached. Please upgrade. Resets in 2h26m1s.")).toBe(
      (2 * 3600 + 26 * 60 + 1) * 1000,
    )
    expect(parseResetDelay("reason:QUOTA_EXHAUSTED quotaResetDelay:4m42s")).toBe((4 * 60 + 42) * 1000)
    expect(parseResetDelay("retryDelay:1.5s")).toBe(1500)
    expect(parseResetDelay("Resets in 500ms")).toBe(500)
    const now = Date.parse("2026-11-26T17:00:00Z")
    expect(parseResetDelay("quotaResetTimeStamp:2026-11-26T18:30:00Z", now)).toBe(90 * 60 * 1000)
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

describe("final turn usage", () => {
  // A real Gemini 4 Hydrogen turn: ~40 tool steps of ~125k context each. agy's
  // result is the turn total, which OpenCode showed as 5,421,481 / 1,048,576.
  const step = (input: number, cache: number) => ({ input_tokens: input, cache_read_tokens: cache, output_tokens: 150, thinking_tokens: 20 })

  test("the final response's own step usage is the context, not the turn total", () => {
    const steps = Array.from({ length: 40 }, (_, index) => step(2_500, 100_000 + index * 600))
    const reportedSum = steps.reduce(
      (sum, item) => ({
        input_tokens: sum.input_tokens + item.input_tokens,
        cache_read_tokens: sum.cache_read_tokens + item.cache_read_tokens,
        output_tokens: sum.output_tokens + item.output_tokens,
        thinking_tokens: sum.thinking_tokens + item.thinking_tokens,
      }),
      { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
    )
    const last = step(2_800, 126_100)
    const total = {
      input_tokens: reportedSum.input_tokens + last.input_tokens,
      cache_read_tokens: reportedSum.cache_read_tokens + last.cache_read_tokens,
      output_tokens: reportedSum.output_tokens + last.output_tokens,
      thinking_tokens: reportedSum.thinking_tokens + last.thinking_tokens,
    }
    // With its own step usage.
    const own = finalUsage(total, last, steps[39], reportedSum)
    expect(own.input + own.cacheRead).toBe(128_900)
    // Without: the cumulative total minus every step already reported.
    const derived = finalUsage(total, steps[39], steps[39], reportedSum)
    expect(derived.input + derived.cacheRead).toBe(128_900)
    expect(derived.output).toBe(150)
  })

  test("a per-response result is used as is", () => {
    const usage = finalUsage(step(3_000, 120_000), undefined, undefined, step(2_000, 400_000))
    expect(usage.input + usage.cacheRead).toBe(123_000)
    const single = finalUsage(step(10, 20), undefined, undefined, undefined)
    expect(single.input + single.cacheRead).toBe(30)
  })
})
