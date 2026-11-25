/**
 * OpenChamber usage service for the Antigravity CLI. OpenChamber starts this
 * on demand and asks it `usage.read`; the answer is every account's quota
 * from agy's own `/quota` command (see ../../src/accounts-core.mjs).
 */

import { createServer } from "node:http"
import { openChamberUsage } from "../../src/accounts-core.mjs"

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT)
const token = process.env.OPENCHAMBER_SERVICE_TOKEN
if (!port || !token) {
  console.error("This service is started by OpenChamber.")
  process.exit(1)
}

function reply(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) })
  res.end(text)
}

async function body(req) {
  let text = ""
  for await (const chunk of req) {
    text += chunk
    if (text.length > 1_000_000) throw new Error("request too large")
  }
  return text ? JSON.parse(text) : {}
}

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return reply(res, 200, { ok: true })
  if (req.headers.authorization !== `Bearer ${token}`) return reply(res, 401, { error: "unauthorized" })
  if (req.method !== "POST" || req.url !== "/quota") return reply(res, 404, { error: "not found" })
  try {
    const request = await body(req)
    if (request.method !== "usage.read") {
      return reply(res, 200, { ok: false, error: { message: `Unsupported method ${request.method}`, code: "UNSUPPORTED" } })
    }
    // OpenChamber waits 20 s; agy answers /quota in a few seconds per account.
    const data = await openChamberUsage({ timeoutMs: 15_000 })
    return reply(res, 200, { ok: true, data })
  } catch (error) {
    return reply(res, 200, {
      ok: false,
      error: { message: String(error?.message ?? error).slice(0, 2000) || "Antigravity quota failed.", code: "AGY_QUOTA" },
    })
  }
}).listen(port, "127.0.0.1")
