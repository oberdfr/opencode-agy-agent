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
  environmentFromSystem,
  MCP_SERVER,
  utilityBody,
} from "../src/host.ts"
import { desiredEntry, ensureMcpServer } from "../src/gemini.ts"
import { sharedGateway } from "../src/gateway.ts"
import { mergePermissions } from "../src/session-manager.ts"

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
    nativePrompt: false,
    base: "You are OpenCode, the best coding agent.",
    role: "You are a senior engineer.",
    instructions: "Use tabs. Run the tests.",
    environment: "<env>Working directory: /tmp/project</env>",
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
  test("isolated mode mirrors Claude Agent: runtime note, base, role, instructions, OpenCode tools", () => {
    const text = body()
    expect(text.startsWith("<runtime_info>")).toBe(true)
    expect(text).toContain("You are OpenCode, the best coding agent.")
    expect(text).toContain("# Agent role (from OpenCode)\nYou are a senior engineer.")
    expect(text).toContain("Use tabs. Run the tests.")
    expect(text).toContain("Working directory: /tmp/project")
    expect(text).toContain("call_mcp_tool")
    expect(text).toContain(`ServerName: "${MCP_SERVER}"`)
    expect(text).toContain("<tool name=\"shell\">")
  })

  test("native-prompt mode lists the tools and how to reach them", () => {
    const text = body({ nativePrompt: true })
    expect(text).toContain("call_mcp_tool")
    expect(text).toContain(`ServerName: "${MCP_SERVER}"`)
    expect(text).toContain("<tool name=\"shell\">")
    expect(text).not.toContain("You are OpenCode, the best coding agent.")
  })

  test("utility prompt uses the request's system messages", () => {
    expect(
      utilityBody([
        { role: "system", content: "Generate a title." },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ] as LanguageModelV3Prompt),
    ).toBe("Generate a title.")
    expect(utilityBody([] as LanguageModelV3Prompt)).toContain("text generation helper")
  })

  test("environment comes from OpenCode's core/environment source", () => {
    const env = environmentFromSystem([
      { text: "base" },
      { text: "x", metadata: { experimental: { instructions: [{ key: "core/environment", text: "ENV" }] } } },
    ])
    expect(env).toBe("ENV")
  })

  test("agent name is deterministic and content-addressed", () => {
    const a = agentName("ses_1", "body-a")
    expect(agentName("ses_1", "body-a")).toBe(a)
    expect(agentName("ses_1", "body-b")).not.toBe(a)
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

    const agent = await ensureAgentFile({ sessionID: "ses_test", body: body(), isolated: true })
    const text = await readFile(agent.path, "utf8")
    expect(text).toContain("tools: []")
    expect(text).toContain("excludeDefaultComponents: true")
    expect(text).toContain("mainAgent: true")
    expect(text).toContain("<!-- managed by opencode-agy-agent -->")
    expect(text).toContain("<runtime_info>")

    const mediaAgent = await ensureAgentFile({
      sessionID: "ses_test",
      body: body({ mediaDir: "/tmp/opencode/agy-agent" }),
      isolated: true,
      tools: ["read_file"],
    })
    const mediaText = await readFile(mediaAgent.path, "utf8")
    expect(mediaText).toContain('tools: ["read_file"]')
    expect(mediaText).toContain("/tmp/opencode/agy-agent")
    expect(mediaAgent.name).not.toBe(agent.name)

    const native = await ensureAgentFile({ sessionID: "ses_test", body: body(), isolated: false })
    expect(await readFile(native.path, "utf8")).not.toContain("excludeDefaultComponents")
    expect(native.name).not.toBe(agent.name)
    const util = await ensureAgentFile({ sessionID: "x", body: "b", isolated: true, unique: true })
    const util2 = await ensureAgentFile({ sessionID: "x", body: "b", isolated: true, unique: true })
    expect(util.name).not.toBe(util2.name)

    const agents = join(dir, "config", "agents")
    const userFile = join(agents, "opencode-agy-user.md")
    await writeFile(userFile, "---\nname: user\n---\nkeep me\n", "utf8")

    await cleanupAgentFiles(0, (path) => path === native.path)
    const remaining = await readdir(agents)
    expect(remaining).not.toContain(`${agent.name}.md`)
    expect(remaining).toContain(`${native.name}.md`)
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
    expect(resolved).toMatchObject({ resolved: 1, aborted: false })

    const response = await responsePromise
    expect(response.status).toBe(200)
    const result = (await response.json()) as { content: Array<{ type: string; text: string }>; isError: boolean }
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: "text", text: "bridge-ok" }])

    expect(gateway.hasPending("session-1")).toBe(false)
  }, 15_000)

  test("queues a parallel call that arrives after the step closed its stream", async () => {
    const gateway = new AgyToolGateway()
    await gateway.start()
    cleanups.push(async () => gateway.close())
    const headers = { authorization: `Bearer ${gateway.token}`, "content-type": "application/json" }

    const first: ToolCall[] = []
    gateway.register("session-parallel", tools, {
      emit: (call) => first.push(call),
      park: () => {},
    })
    const firstResponse = fetch(`${gateway.url}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "session-parallel", name: "shell", arguments: { command: "ls" } }),
    })
    while (first.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    // OpenCode's step ends as soon as the first tool call is emitted.
    gateway.finishStep("session-parallel", true)

    // A second parallel call arrives while OpenCode runs the first tool.
    const secondResponse = fetch(`${gateway.url}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "session-parallel", name: "skill", arguments: { name: "pdf" } }),
    })
    // It must not be rejected or lost while the stream is closed.
    await new Promise((resolve) => setTimeout(resolve, 30))

    const resumed: ToolCall[] = []
    gateway.register("session-parallel", tools, {
      emit: (call) => resumed.push(call),
      park: () => {},
    })
    expect(resumed).toHaveLength(1)
    expect(resumed[0].name).toBe("skill")
    gateway.resolve("session-parallel", toolPrompt(resumed[0].id, "late-ok"))
    const late = (await (await secondResponse).json()) as { content: Array<{ text: string }> }
    expect(late.content[0].text).toBe("late-ok")

    // The first call is still usable after the park/resume round trip.
    gateway.resolve("session-parallel", toolPrompt(first[0].id, "first-ok"))
    const early = (await (await firstResponse).json()) as { content: Array<{ text: string }> }
    expect(early.content[0].text).toBe("first-ok")
  }, 15_000)

  test("stages trailing synthetic tool-result media and inline tool image-data into mediaRoot", async () => {
    const mediaDir = await mkdtemp(join(tmpdir(), "agy-gw-media-"))
    const previous = process.env.AGY_AGENT_MEDIA_DIR
    process.env.AGY_AGENT_MEDIA_DIR = mediaDir
    cleanups.push(async () => {
      if (previous === undefined) delete process.env.AGY_AGENT_MEDIA_DIR
      else process.env.AGY_AGENT_MEDIA_DIR = previous
    })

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
    gateway.register("session-media", tools, {
      emit: (call) => {
        emitted = call
        release?.()
      },
      park: () => {},
    })

    const responsePromise = fetch(`${gateway.url}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "session-media", name: "shell", arguments: { command: "read" } }),
    })
    const call = await emittedPromise

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const promptWithMedia = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: call.id,
            toolName: "read",
            output: { type: "text", value: "Image read successfully" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          {
            type: "file",
            data: pngBytes.toString("base64"),
            mediaType: "image/png",
            filename: "pic.png",
          },
        ],
      },
    ] as unknown as LanguageModelV3Prompt

    const resolved = gateway.resolve("session-media", promptWithMedia)
    expect(resolved).toMatchObject({ resolved: 1, aborted: false })
    const result = (await (await responsePromise).json()) as {
      content: Array<{ type: string; text: string }>
      isError: boolean
    }
    expect(result.isError).toBe(false)
    const combined = result.content.map((c) => c.text).join("\n")
    expect(combined).toContain("Image read successfully")
    const match = /\[Attached image: ([^\]]+)\]/.exec(combined)
    expect(match).not.toBeNull()
    expect(match![1].startsWith(mediaDir)).toBe(true)
    expect(Buffer.compare(await readFile(match![1]), pngBytes)).toBe(0)
  }, 15_000)
})

describe("scoped read_file permissions", () => {
  test("allows mcp + mediaRoot and denies workspace/system paths without blocking mediaRoot ancestors", () => {
    const previous = process.env.AGY_AGENT_MEDIA_DIR
    process.env.AGY_AGENT_MEDIA_DIR = "/tmp/opencode/agy-agent"
    cleanups.push(async () => {
      if (previous === undefined) delete process.env.AGY_AGENT_MEDIA_DIR
      else process.env.AGY_AGENT_MEDIA_DIR = previous
    })
    const perms = mergePermissions(undefined, true, "/tmp/my-project") as {
      allow: string[]
      deny: string[]
    }
    expect(perms.allow).toContain(`mcp(${MCP_SERVER}/*)`)
    expect(perms.allow).toContain("read_file(/tmp/opencode/agy-agent)")
    expect(perms.deny).toContain("read_file(/tmp/my-project)")
    expect(perms.deny).toContain("read_file(/etc)")
    expect(perms.deny).not.toContain("read_file(/tmp)")

    // When workspace is an ancestor of mediaRoot, do not add a deny that would override allow.
    const ancestorPerms = mergePermissions(undefined, true, "/tmp/opencode") as {
      allow: string[]
      deny: string[]
    }
    expect(ancestorPerms.deny).not.toContain("read_file(/tmp/opencode)")
  })
})

describe("shared gateway", () => {
  test("every plugin instance gets the same live gateway", async () => {
    const a = await sharedGateway()
    const b = await sharedGateway()
    expect(a).toBe(b)
    const health = await fetch(`${a.url}/health`, { headers: { authorization: `Bearer ${a.token}` } })
    expect(health.status).toBe(200)
  })
})

describe("mcp_config.json entry", () => {
  test("writes an eager opencode server, migrates the legacy entry, keeps others, refuses a foreign one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-mcp-test-"))
    const previous = process.env.ANTIGRAVITY_GEMINI_DIR
    process.env.ANTIGRAVITY_GEMINI_DIR = dir
    cleanups.push(async () => {
      if (previous === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR
      else process.env.ANTIGRAVITY_GEMINI_DIR = previous
    })
    const client = "/x/opencode-agy-agent/src/mcp-client.mjs"
    const config = join(dir, "config", "mcp_config.json")
    const { mkdir } = await import("node:fs/promises")
    await mkdir(join(dir, "config"), { recursive: true })
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          ghidra: { serverUrl: "https://example.invalid/mcp" },
          "opencode-agy-tools": { command: "node", args: [client], disabled: false },
        },
      }),
    )
    const result = await ensureMcpServer({ clientPath: client, command: "node" })
    expect(result.ok).toBe(true)
    const written = JSON.parse(await readFile(config, "utf8"))
    expect(Object.keys(written.mcpServers).sort()).toEqual(["ghidra", MCP_SERVER])
    const entry = written.mcpServers[MCP_SERVER]
    expect(entry.forceAllToolsEager).toBe(true)
    expect(entry.timeoutSeconds).toBe(86400)
    expect(entry.command.startsWith("/")).toBe(true)
    expect(entry).toEqual(desiredEntry(client, entry.command))

    await writeFile(config, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: "other", args: ["srv"] } } }))
    const foreign = await ensureMcpServer({ clientPath: client, command: "node" })
    expect(foreign.ok).toBe(false)
    expect(JSON.parse(await readFile(config, "utf8")).mcpServers[MCP_SERVER].command).toBe("other")

    // A deleted test worktree of this plugin (any directory name) left its
    // path behind: the installed plugin must take the entry back.
    const stale = "/tmp/gone-scratch/wt/src/mcp-client.mjs"
    await writeFile(config, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: "/usr/bin/node", args: [stale] } } }))
    const reclaimed = await ensureMcpServer({ clientPath: client, command: "node" })
    expect(reclaimed.ok).toBe(true)
    expect(JSON.parse(await readFile(config, "utf8")).mcpServers[MCP_SERVER].args).toEqual([client])

    // Someone else's existing mcp-client.mjs stays theirs.
    const otherDir = join(dir, "other-tool")
    await mkdir(join(otherDir, "src"), { recursive: true })
    await writeFile(join(otherDir, "package.json"), JSON.stringify({ name: "someone-else" }))
    await writeFile(join(otherDir, "src", "mcp-client.mjs"), "")
    const theirs = join(otherDir, "src", "mcp-client.mjs")
    await writeFile(config, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: "/usr/bin/node", args: [theirs] } } }))
    expect((await ensureMcpServer({ clientPath: client, command: "node" })).ok).toBe(false)
  })
})

describe("long tool results", () => {
  test("a result over agy's inline limit is saved whole under mediaRoot and agy gets its start and the path", async () => {
    const { boundToolResult, INLINE_RESULT_BYTES } = await import("../src/gateway.ts")
    const { mkdtemp, readFile, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const root = await mkdtemp(join(tmpdir(), "agy-bound-"))
    const saved = process.env.AGY_AGENT_MEDIA_DIR
    process.env.AGY_AGENT_MEDIA_DIR = root
    try {
      const small = { content: [{ type: "text" as const, text: "short" }], isError: false }
      expect(boundToolResult(small, "ses_b", "call1")).toBe(small)
      const full = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")
      const bounded = boundToolResult({ content: [{ type: "text", text: full }], isError: false }, "ses_b", "call2")
      const shown = (bounded.content[0] as { text: string }).text
      expect(Buffer.byteLength(shown)).toBeLessThan(INLINE_RESULT_BYTES)
      expect(shown.startsWith("line 0\nline 1\n")).toBe(true)
      const path = /saved at (\S+)\./.exec(shown)?.[1]
      expect(path?.startsWith(root)).toBe(true)
      expect(await readFile(path!, "utf8")).toBe(full)
    } finally {
      if (saved === undefined) delete process.env.AGY_AGENT_MEDIA_DIR
      else process.env.AGY_AGENT_MEDIA_DIR = saved
      await rm(root, { recursive: true, force: true })
    }
  })
})

