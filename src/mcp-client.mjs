// Minimal stdio MCP server used by Antigravity's `call_mcp_tool`.
//
// It is registered once in ~/.gemini/config/mcp_config.json. Each agy process
// spawned by the OpenCode plugin inherits OPENCODE_AGY_* environment variables;
// the MCP child inherits them too. The server forwards tool list/call requests
// to the plugin's localhost gateway, which drives OpenCode's real tools.

import { appendFileSync } from "node:fs"
import http from "node:http"
import readline from "node:readline"

const debugFile = process.env.AGY_AGENT_DEBUG ? process.env.AGY_AGENT_MCP_LOG || "/tmp/opencode/agy-agent-mcp.log" : undefined
function debug(...parts) {
  if (!debugFile) return
  try {
    appendFileSync(debugFile, `${new Date().toISOString()} ${process.pid} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`)
  } catch {
    // best effort
  }
}

// Set only in agy processes the plugin started. Other agy sessions (including
// the plugin's own tool-less utility runs) see this server with no tools.
const gateway = process.env.OPENCODE_AGY_GATEWAY
const token = process.env.OPENCODE_AGY_TOKEN
const session = process.env.OPENCODE_AGY_SESSION
const serverName = process.env.OPENCODE_AGY_SERVER || "opencode"
const configured = Boolean(gateway && token && session)

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n")
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value })
}

function failure(id, message) {
  send({ jsonrpc: "2.0", id, error: { code: -32000, message } })
}

const agent = new http.Agent({ keepAlive: true })

function callGateway(path, init) {
  if (!configured) {
    return Promise.reject(new Error("This agy process was not started by OpenCode (missing OPENCODE_AGY_* environment)."))
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(`${gateway}${path}`)
    const bodyText = typeof init?.body === "string" ? init.body : undefined
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(bodyText !== undefined ? { "content-length": Buffer.byteLength(bodyText) } : {}),
      ...(init?.headers ?? {}),
    }
    // Use node:http with timeout: 0 instead of fetch()/undici, whose 300s
    // headersTimeout aborts long-running OpenCode tools (subagents, prompts).
    const req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: init?.method || "GET",
        headers,
        agent,
        timeout: 0,
      },
      (res) => {
        res.setEncoding("utf8")
        let raw = ""
        res.on("data", (chunk) => {
          raw += chunk
        })
        res.on("end", () => {
          let parsed
          try {
            parsed = raw ? JSON.parse(raw) : undefined
          } catch {
            parsed = undefined
          }
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            const detail =
              parsed && typeof parsed.error === "string"
                ? parsed.error
                : res.statusMessage || `HTTP ${status}`
            rejectPromise(new Error(`OpenCode agy gateway: ${detail}`))
            return
          }
          resolvePromise(parsed)
        })
      },
    )
    req.setTimeout(0)
    req.on("error", (error) => rejectPromise(error))
    if (bodyText !== undefined) req.write(bodyText)
    req.end()
  })
}

async function listTools() {
  if (!configured) return []
  const body = await callGateway(`/tools?session=${encodeURIComponent(session)}`, { method: "GET" })
  if (!body || !Array.isArray(body.tools)) return []
  return body.tools
    .filter((tool) => tool && typeof tool.name === "string")
    .map((tool) => ({
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : "",
      inputSchema:
        tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object" },
    }))
}

async function callTool(name, args) {
  const body = await callGateway("/call", {
    method: "POST",
    body: JSON.stringify({ session, name, arguments: args ?? {} }),
  })
  const content = Array.isArray(body?.content) ? body.content : []
  return {
    content:
      content.length > 0
        ? content
        : [{ type: "text", text: "The OpenCode tool returned no content." }],
    isError: body?.isError === true,
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  if (!message || typeof message !== "object") return
  const id = message.id
  debug("<-", message.method ?? "response", configured ? "configured" : "unconfigured")
  if (message.method === "initialize") {
    result(id, {
      protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: serverName, version: "1.0.0" },
    })
    return
  }
  if (message.method === "tools/list") {
    listTools().then(
      (tools) => {
        debug("tools/list ->", tools.length, tools.map((tool) => tool.name))
        result(id, { tools })
      },
      (error) => {
        debug("tools/list failed", String(error?.message ?? error))
        failure(id, error instanceof Error ? error.message : String(error))
      },
    )
    return
  }
  if (message.method === "tools/call") {
    const name = message.params?.name
    if (typeof name !== "string") {
      failure(id, "Missing tool name.")
      return
    }
    callTool(name, message.params?.arguments).then(
      (value) => result(id, value),
      (error) => result(id, { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true }),
    )
    return
  }
  if (message.method === "ping") {
    result(id, {})
    return
  }
  // Ignore notifications and unknown methods without an id.
  if (id !== undefined) failure(id, `Unsupported MCP method: ${message.method}`)
})
rl.on("close", () => {
  agent.destroy()
  process.exit(0)
})
