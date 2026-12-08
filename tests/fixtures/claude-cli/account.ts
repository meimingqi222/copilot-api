/**
 * A fake `claude` for the sign-in tests: `auth login --claudeai` and
 * `-p /usage`, keeping its sign-in in `$CLAUDE_CONFIG_DIR/.credentials.json`
 * the way Claude Code does on Linux.
 *
 * `FAKE_CLAUDE_ACCOUNT`:
 *   (unset)     sign-in takes `good-code#fake-state`; /usage renews nothing
 *   old         Claude Code too old for `--claudeai`
 *   refresh     /usage refreshes the sign-in (new tokens, later expiry)
 *   refused     /usage finds the refresh refused and clears the sign-in
 */

import fs from "node:fs"
import path from "node:path"

const mode = process.env.FAKE_CLAUDE_ACCOUNT ?? ""
const dir = process.env.CLAUDE_CONFIG_DIR ?? ""
const file = path.join(dir, ".credentials.json")
const args = process.argv.slice(2)

function writeSignIn(oauth: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: oauth }))
}

async function readLine(): Promise<string> {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true })
    if (buffer.includes("\n")) break
  }
  return buffer.trim()
}

if (args[0] === "auth" && args[1] === "login") {
  if (mode === "old" || !args.includes("--claudeai")) {
    process.stderr.write("error: unknown option '--claudeai'\n")
    process.exit(1)
  }
  // As Claude Code 2.1.33x does: the browser gets the full link with its
  // state, and the printed fallback is a short link without one.
  const browser = process.env.BROWSER
  if (browser)
    Bun.spawnSync([
      browser,
      "https://claude.com/cai/oauth/authorize?code=true&client_id=fake&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback&state=fake-state",
    ])
  process.stdout.write(
    "Opening browser to sign in…\nIf the browser didn't open, visit:\n"
      + "https://claude.ai/oauth/authorize?short-link-id\n"
      + "Paste code here if prompted > ",
  )
  const pasted = await readLine()
  if (pasted !== "good-code#fake-state") {
    process.stdout.write("\nOAuth error: Invalid code\n")
    process.exit(1)
  }
  writeSignIn({
    accessToken: "signed-in-access",
    refreshToken: "signed-in-refresh",
    expiresAt: Date.now() + 8 * 3600_000,
    scopes: ["user:inference", "user:profile"],
    subscriptionType: "max",
  })
  fs.writeFileSync(
    path.join(dir, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        accountUuid: "acct-uuid-1",
        emailAddress: "someone@example.com",
        organizationUuid: "org-uuid-1",
        organizationName: "Example Org",
      },
    }),
  )
  process.stdout.write("\nLogin successful.\n")
  process.exit(0)
}

if (args[0] === "-p" && args[1] === "/usage") {
  if (mode === "refresh") {
    writeSignIn({
      accessToken: "renewed-access",
      refreshToken: "renewed-refresh",
      expiresAt: Date.now() + 8 * 3600_000,
      scopes: ["user:inference", "user:profile"],
    })
  } else if (mode === "refused") {
    writeSignIn({ accessToken: "", refreshToken: "", expiresAt: null })
    process.stdout.write(
      "OAuth session expired and could not be refreshed. Please run /login\n",
    )
    process.exit(1)
  }
  process.stdout.write('{"type":"result","result":"usage"}\n')
  process.exit(0)
}

process.stderr.write(`fake claude: unexpected arguments ${args.join(" ")}\n`)
process.exit(2)
