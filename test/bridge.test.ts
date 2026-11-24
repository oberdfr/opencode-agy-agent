import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AgyToolGateway,
  collectToolResults,
  convertToolResult,
  type ToolCall,
} from "../src/gateway.ts"
import {
  agentBody,
  agentName,
  cleanupAgentFiles,
  ensureAgentFile,
  MCP_SERVER,
} from "../src/host.ts"

const tools: LanguageModelV3FunctionTool[] = [
  {
    type: "function",
    name: "shell",
    description: "Run a shell command.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    type: "function",
    name: "skill",
    description: "Load a skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
]

function body(overrides: Partial<Parameters<typeof agentBody>[0]> = {}): string {
  return agentBody({
    agentID: "build",
    role: "You are a senior engineer.",
    instructions: "Use tabs. Run the tests.",
    plan: false,
    directory: "/tmp/project",
    tools,
    serverName: MCP_SERVER,
    ...overrides,
  })
}

function toolPrompt(callID: string, value: string): LanguageModelV3Prompt {
  return [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: callID,
          toolName: "shell",
          output: { type: "text", value },
        },
      ],
    },
  ] as LanguageModelV3Prompt
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe("custom agent prompt", () => {
  test("carries the OpenCode instructions and the complete tool catalog", () => {
    const text = body()
    expect(text).toContain("# OpenCode host")
    expect(text).toContain(MCP_SERVER)
    expect(text).toContain("Antigravity's native file, shell, edit, browser, and subagent tools are disabled")
    expect(text).toContain("You are a senior engineer.")
    expect(text).toContain("Use tabs. Run the tests.")
    expect(text).toContain("### `shell`")
    expect(text).toContain('"command"')
    expect(text).toContain("### `skill`")
  })

  test("repeats the Plan restriction in the host block", () => {
    expect(body({ plan: true })).toContain("The user selected OpenCode's Plan agent")
  })

  test("agent name is deterministic and content-addressed", () => {
    const a = agentName("ses_1", "body-a")
    const b = agentName("ses_1", "body-a")
    const c = agentName("ses_1", "body-b")
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith("opencode-agy-")).toBe(true)
  })
})

describe("agent files", () => {
  test("writes a tools: [] agent and removes only marked files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-agent-test-"))
    const previous = process.env.ANTIGRAVITY_GEMINI_DIR
    process.env.ANTIGRAVITY_GEMINI_DIR = dir
    cleanups.push(async () => {
      if (previous === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR
      else process.env.ANTIGRAVITY_GEMINI_DIR = previous
    })

    const agent = await ensureAgentFile({ sessionID: "ses_test", body: body() })
    const text = await readFile(agent.path, "utf8")
    expect(text).toContain("tools: []")
    expect(text).toContain("mainAgent: true")
    expect(text).toContain("<!-- managed by opencode-agy-agent -->")
    expect(text).toContain("# OpenCode host")

    const agents = join(dir, "config", "agents")
    const userFile = join(agents, "opencode-agy-user.md")
    await writeFile(userFile, "---\nname: user\n---\nkeep me\n", "utf8")

    await cleanupAgentFiles(0)
    const remaining = await readdir(agents)
    expect(remaining).not.toContain(`${agent.name}.md`)
    expect(remaining).toContain("opencode-agy-user.md")
  })
})

describe("gateway tool results", () => {
  test("maps text, json, errors, and content", () => {
    expect(convertToolResult({ type: "text", value: "ok" })).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })
    expect(convertToolResult({ type: "error-text", value: "bad" })).toEqual({
      content: [{ type: "text", text: "bad" }],
      isError: true,
    })
    expect(convertToolResult({ type: "json", value: { answer: 42 } })).toEqual({
      content: [{ type: "text", text: '{"answer":42}' }],
      isError: false,
    })
    expect(convertToolResult({ type: "execution-denied", reason: "no" })).toEqual({
      content: [{ type: "text", text: "no" }],
      isError: true,
    })
    const content = convertToolResult({
      type: "content",
      value: [
        { type: "text", text: "a" },
        { type: "image-data", data: "AAAA", mediaType: "image/png" },
      ],
    })
    expect(content.content).toEqual([
      { type: "text", text: "a" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ])
    expect(content.isError).toBe(false)
  })

  test("collects tool-result parts", () => {
    const parts = collectToolResults(toolPrompt("call-1", "hello"))
    expect(parts).toHaveLength(1)
    expect(parts[0].toolCallId).toBe("call-1")
  })
})

describe("gateway HTTP bridge", () => {
  test("lists tools and releases a blocked call with OpenCode's result", async () => {
    const gateway = new AgyToolGateway()
    await gateway.start()
    cleanups.push(async () => gateway.close())
    const headers = { authorization: `Bearer ${gateway.token}`, "content-type": "application/json" }

    let emitted: ToolCall | undefined
    let release: (() => void) | undefined
    const emittedPromise = new Promise<ToolCall>((resolve) => {
      release = () => {
        if (emitted) resolve(emitted)
      }
    })
    gateway.register("session-1", tools, {
      emit: (call) => {
        emitted = call
        release?.()
      },
      park: () => {},
    })

    const listed = await fetch(`${gateway.url}/tools?session=session-1`, { headers })
    expect(listed.status).toBe(200)
    const catalog = (await listed.json()) as { tools: Array<{ name: string }> }
    expect(catalog.tools.map((tool) => tool.name)).toEqual(["shell", "skill"])

    const responsePromise = fetch(`${gateway.url}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "session-1", name: "shell", arguments: { command: "ls" } }),
    })
    const call = await emittedPromise
    expect(call.name).toBe("shell")
    expect(JSON.parse(call.input)).toEqual({ command: "ls" })

    const resolved = gateway.resolve("session-1", toolPrompt(call.id, "bridge-ok"))
    expect(resolved).toEqual({ resolved: 1, aborted: false })

    const response = await responsePromise
    expect(response.status).toBe(200)
    const result = (await response.json()) as { content: Array<{ type: string; text: string }>; isError: boolean }
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: "text", text: "bridge-ok" }])

    expect(gateway.hasPending("session-1")).toBe(false)
  }, 15_000)
})
