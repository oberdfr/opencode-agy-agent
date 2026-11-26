#!/usr/bin/env node
/**
 * Manage the Antigravity accounts opencode-agy-agent switches between.
 *
 *   agy-accounts list            accounts and their quota
 *   agy-accounts add             sign in another Google account (agy does the sign-in)
 *   agy-accounts remove <id>     forget an added account
 *   agy-accounts enable <id>     offer an account for switching again
 *   agy-accounts disable <id>    keep an account but never switch to it
 *   agy-accounts use <id>        select an account (OpenChamber's selection wins when it changes)
 *
 * `system` is the account `agy` itself is signed in to. It is used only when
 * no account was added, or when it is the selected one.
 */

import {
  listAccounts,
  refreshQuotas,
  removeAccount,
  setAccountEnabled,
  setSelectedAccount,
  startLogin,
} from "../src/accounts-core.mjs"

const [command = "list", argument] = process.argv.slice(2)

async function list() {
  const { accounts, cache } = await refreshQuotas({ force: true })
  const all = await listAccounts()
  for (const account of all) {
    const entry = cache.accounts[account.id]
    const flags = [
      account.id === cache.selected ? "selected" : "",
      account.id === cache.active ? "in use" : "",
      account.disabled ? "disabled" : ""].filter(Boolean)
    console.log(`${account.id}\t${account.label}${flags.length ? `\t(${flags.join(", ")})` : ""}`)
    if (!accounts.some((enabled) => enabled.id === account.id)) continue
    if (!entry) continue
    if (!entry.ok) {
      console.log(`\t${entry.error}`)
      continue
    }
    for (const window of entry.windows) {
      const reset = window.resetAt ? new Date(window.resetAt).toLocaleString() : "?"
      console.log(`\t${window.group}\t${window.kind}\t${window.remainingPercent}% left\tresets ${reset}`)
    }
    for (const [group, until] of Object.entries(entry.exhausted ?? {})) {
      if (until > Date.now()) console.log(`\tout of quota for ${group} until ${new Date(until).toLocaleString()}`)
    }
  }
}

async function add() {
  const login = await startLogin()
  console.log("Open this address and sign in with the Google account to add:\n")
  console.log(login.url + "\n")
  console.log("Waiting for the sign-in (Ctrl+C to cancel)...")
  process.once("SIGINT", () => {
    void login.cancel().finally(() => process.exit(130))
  })
  const account = await login.done
  console.log(`Added ${account.email ?? account.id}${account.tier ? ` (${account.tier})` : ""} as ${account.id}.`)
}

const commands = {
  list,
  add,
  remove: async () => removeAccount(required()),
  enable: async () => setAccountEnabled(required(), true),
  disable: async () => setAccountEnabled(required(), false),
  use: async () => setSelectedAccount(required()),
}

function required() {
  if (!argument) {
    console.error(`usage: agy-accounts ${command} <id>   (see: agy-accounts list)`)
    process.exit(2)
  }
  return argument
}

const run = commands[command]
if (!run) {
  console.error("usage: agy-accounts list|add|remove <id>|enable <id>|disable <id>|use <id>")
  process.exit(2)
}
run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
