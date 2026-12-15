// The Amazon Quick desktop app's sign-in on the proxy host, ported from
// magpie-aws-quick lib/credman.mjs, lib/wincred.mjs and lib/outpost.mjs (MIT,
// see MAGPIE-AWS-QUICK-LICENSE).
//
// - Windows: the app keeps its OIDC session as generic credentials
//   `quickwork-<provider>-<profile>` (UTF-16 JSON, chunked past ~2.5 KB).
//   They are read once, refreshed with the same OIDC client, and rotated
//   tokens are written back so the desktop app keeps working.
// - Elsewhere (or when that read fails): the app's bundled backend,
//   `quickwork-agent --outpost-only`, runs on a loopback port with our own
//   instance token piped to stdin and mints sessions from the OS credential
//   store through /auth/sncs-session.
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"

import { QuickError } from "~/services/aws-quick/socket"

// ── Windows Credential Manager ──────────────────────────────────────

const PS_READ = String.raw`
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class CM {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type;
    public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredEnumerate(string filter, int flags, out int count, out IntPtr creds);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static string Read(string t) {
    IntPtr p; if (!CredRead(t, 1, 0, out p)) return null;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    var b = new byte[c.CredentialBlobSize];
    Marshal.Copy(c.CredentialBlob, b, 0, b.Length); CredFree(p);
    return System.Text.Encoding.Unicode.GetString(b);
  }
  public static List<string> Enum(string prefix) {
    int n; IntPtr arr; var list = new List<string>();
    if (!CredEnumerate(null, 0, out n, out arr)) return list;
    for (int i = 0; i < n; i++) {
      IntPtr p = Marshal.ReadIntPtr(arr, i * IntPtr.Size);
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.TargetName != null && c.TargetName.StartsWith(prefix)) list.Add(c.TargetName);
    }
    CredFree(arr); return list;
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$out = @()
foreach ($t in [CM]::Enum('quickwork-')) {
  if ($t -match '_chunk_' -or $t.StartsWith('session@')) { continue }
  $raw = [CM]::Read($t)
  if ($null -eq $raw) { continue }
  $json = $raw
  if ($raw -match '"__chunks__"\s*:\s*(\d+)') {
    $n = [int]$Matches[1]; $sb = New-Object Text.StringBuilder
    for ($i = 0; $i -lt $n; $i++) {
      $part = [CM]::Read($t + '_chunk_' + $i)
      if ($null -eq $part) { break }
      [void]$sb.Append($part)
    }
    $json = $sb.ToString()
  }
  try { $obj = $json | ConvertFrom-Json } catch { continue }
  if ($obj.refresh_token) {
    $out += [pscustomobject]@{ target = $t; data = $obj }
  }
}
if ($out.Count -eq 0) { '[]' }
elseif ($out.Count -eq 1) { $out[0] | ConvertTo-Json -Depth 8 -Compress }
else { ,$out | ConvertTo-Json -Depth 8 -Compress }
`

const PS_WRITE = String.raw`
$ErrorActionPreference = 'Stop'
$Target = __TARGET__
$JsonFile = __JSONFILE__
$src = @'
using System;
using System.Runtime.InteropServices;
public class CMW {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type;
    public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  public static bool Exists(string t) { IntPtr p; bool ok = CredRead(t, 1, 0, out p); if (ok) CredFree(p); return ok; }
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static bool Write(string t, byte[] blob) {
    if (blob.Length > 2560) return false;
    var c = new CREDENTIAL();
    c.Type = 1; c.TargetName = t; c.UserName = "session"; c.Persist = 2;
    c.CredentialBlobSize = blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);
    Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
    bool ok = CredWrite(ref c, 0);
    Marshal.FreeHGlobal(c.CredentialBlob);
    return ok;
  }
  public static bool Delete(string t) { return CredDelete(t, 1, 0); }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$json = [IO.File]::ReadAllText($JsonFile, [Text.Encoding]::UTF8)
$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($json))).Replace('-','').ToLower()
$chars = $json.ToCharArray()
$maxChars = 1200
$parts = @()
$pos = 0
while ($pos -lt $chars.Length) {
  $len = [Math]::Min($maxChars, $chars.Length - $pos)
  if ($pos + $len -lt $chars.Length) {
    $u = [int][char]$chars[$pos + $len - 1]
    if ($u -ge 0xD800 -and $u -le 0xDBFF) { $len -= 1 }
  }
  if ($len -lt 1) { $len = [Math]::Min(2, $chars.Length - $pos) }
  $parts += ,([Text.Encoding]::Unicode.GetBytes(-join $chars[$pos..($pos + $len - 1)]))
  $pos += $len
}
$manifest = ('{"__chunks__": ' + $parts.Count + ', "__sha__": "' + $sha + '"}')
function Write-Target([string]$t) {
  [void][CMW]::Write($t, [Text.Encoding]::Unicode.GetBytes($manifest))
  for ($i = 0; $i -lt $parts.Count; $i++) { [void][CMW]::Write($t + '_chunk_' + $i, $parts[$i]) }
  for ($i = $parts.Count; $i -lt 16; $i++) { [void][CMW]::Delete($t + '_chunk_' + $i) }
}
Write-Target $Target
$twin = 'session@' + $Target
if ([CMW]::Exists($twin)) { Write-Target $twin }
Write-Output 'ok'
`

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(new Error(`PowerShell failed: ${stderr || error.message}`))
        else resolve(stdout)
      },
    )
  })
}

interface CredManEntry {
  target: string
  data: Record<string, unknown>
}

/** Parse the reader's stdout; PowerShell 5.1 wraps arrays as {value, Count}. */
export function parseCredentialsOutput(text: string): Array<CredManEntry> {
  const trimmed = text.trim()
  if (!trimmed || trimmed === "[]") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const wrapped = parsed as { value?: unknown }
  if (parsed && !Array.isArray(parsed) && Array.isArray(wrapped.value))
    parsed = wrapped.value
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (item): item is CredManEntry => {
      const entry = item as Partial<CredManEntry> | null
      return (
        typeof entry?.target === "string"
        && typeof entry.data?.refresh_token === "string"
      )
    },
  )
}

const quickHome = () => path.join(os.homedir(), ".quickwork")
const DEVICE_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

/** The desktop profile's own device id for a credential target, read-only. */
export function profileDeviceId(target: string, home = quickHome()): string {
  try {
    const entries = (
      JSON.parse(readFileSync(path.join(home, "profiles.json"), "utf8")) as {
        entries?: Array<{ id?: string; data_path?: string }>
      }
    ).entries
    const hit = (entries ?? [])
      .filter((entry) => entry.id && target.includes(entry.id))
      .sort((a, b) => (b.id?.length ?? 0) - (a.id?.length ?? 0))[0]
    if (!hit?.id) return ""
    const id = readFileSync(
      path.join(
        home,
        hit.data_path || path.join("profiles", hit.id),
        "device_id",
      ),
      "utf8",
    ).trim()
    return DEVICE_ID.test(id) ? id : ""
  } catch {
    return ""
  }
}

/** The signed-in desktop profile's session, preferring `last_active`. */
export async function readCredManSession(): Promise<CredManEntry | undefined> {
  if (process.platform !== "win32") return undefined
  const entries = await readCredManEntries()
  if (!entries.length) return undefined
  let active = ""
  try {
    active = String(
      (
        JSON.parse(
          readFileSync(path.join(quickHome(), "profiles.json"), "utf8"),
        ) as { last_active?: unknown }
      ).last_active ?? "",
    )
  } catch {
    // no profiles file: first entry
  }
  return (
    (active && entries.find((e) => e.target.includes(active))) || entries[0]
  )
}

/** Write rotated tokens back so the desktop app keeps working. */
export async function writeCredManTokens(
  target: string,
  tokens: { accessToken: string; refreshToken: string; expiresAt?: number },
): Promise<void> {
  if (process.platform !== "win32") return
  const entry = (await readCredManEntries()).find((e) => e.target === target)
  const blob = {
    ...entry?.data,
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    ...(tokens.expiresAt && {
      access_token_expiry: Math.floor(tokens.expiresAt / 1000),
    }),
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "qw-cred-"))
  const file = path.join(dir, "session.json")
  try {
    writeFileSync(file, JSON.stringify(blob), { mode: 0o600 })
    await runPowerShell(
      PS_WRITE.replace("__TARGET__", psString(target)).replace(
        "__JSONFILE__",
        psString(file),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A single-quoted PowerShell literal. */
const psString = (value: string): string => `'${value.replaceAll("'", "''")}'`

async function readCredManEntries(): Promise<Array<CredManEntry>> {
  return parseCredentialsOutput(await runPowerShell(PS_READ))
}

// ── Local outpost (quickwork-agent --outpost-only) ──────────────────

const AGENT =
  process.platform === "win32" ? "quickwork-agent.exe" : "quickwork-agent"

function agentCandidates(): Array<string> {
  const home = os.homedir()
  const dirs =
    process.platform === "win32" ?
      [
        process.env.LOCALAPPDATA
          && path.join(process.env.LOCALAPPDATA, "quickwork", "agent"),
        process.env.APPDATA
          && path.join(process.env.APPDATA, "quickwork", "agent"),
        process.env.APPDATA
          && path.join(process.env.APPDATA, "Amazon Quick", "agent"),
      ]
    : process.platform === "darwin" ?
      [
        path.join(home, "Library", "Application Support", "quickwork", "agent"),
        path.join(
          home,
          "Library",
          "Application Support",
          "Amazon Quick",
          "agent",
        ),
        "/Applications/Amazon Quick.app/Contents/Resources/agent",
        "/Applications/Amazon Quick.app/Contents/Resources",
      ]
    : [
        path.join(home, ".config", "quickwork", "agent"),
        path.join(home, ".local", "share", "quickwork", "agent"),
      ]
  return dirs
    .filter((d): d is string => Boolean(d))
    .map((d) => path.join(d, AGENT))
}

function agentZipCandidates(): Array<string> {
  if (process.platform === "win32") {
    return [
      process.env.LOCALAPPDATA
        && path.join(process.env.LOCALAPPDATA, "Programs", "quickwork"),
      path.join(
        process.env.ProgramFiles || String.raw`C:\Program Files`,
        "quickwork",
      ),
    ]
      .filter((d): d is string => Boolean(d))
      .map((d) => path.join(d, "resources", "agent.zip"))
  }
  if (process.platform === "darwin")
    return ["/Applications/Amazon Quick.app/Contents/Resources/agent.zip"]
  return ["/opt/quickwork", "/usr/lib/quickwork"].map((d) =>
    path.join(d, "resources", "agent.zip"),
  )
}

/** The app's backend: an extracted copy, else agent.zip extracted to a cache. */
function findQuickAgent(): string {
  const env = process.env.AWS_QUICK_AGENT_PATH
  if (env && existsSync(env)) return env
  for (const candidate of agentCandidates())
    if (existsSync(candidate)) return candidate
  for (const zip of agentZipCandidates()) {
    if (!existsSync(zip)) continue
    const stat = statSync(zip)
    const dest = path.join(
      os.tmpdir(),
      "copilot-api-aws-quick",
      `${stat.size}-${Math.floor(stat.mtimeMs)}`,
    )
    for (const exe of [
      path.join(dest, AGENT),
      path.join(dest, "_internal", AGENT),
    ])
      if (existsSync(exe)) return exe
    mkdirSync(dest, { recursive: true })
    for (const [cmd, args] of [
      ["tar", ["-xf", zip, "-C", dest]],
      ["unzip", ["-o", zip, "-d", dest]],
    ] as const) {
      const result = spawnSync(cmd, [...args], {
        stdio: "ignore",
        timeout: 600_000,
      })
      if (result.status !== 0) continue
      for (const exe of [
        path.join(dest, AGENT),
        path.join(dest, "_internal", AGENT),
      ])
        if (existsSync(exe)) return exe
    }
  }
  throw new QuickError(
    503,
    "Amazon Quick desktop backend (quickwork-agent) not found on this server; install and sign in to the Amazon Quick desktop app first",
  )
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() =>
        resolve(typeof address === "object" && address ? address.port : 0),
      )
    })
  })
}

interface OutpostSession {
  id_token: string
  ws_host: string
  tenant_url?: string
  actor_arn?: string
  aws_account_id?: string
  usable_until?: number
}

class Outpost {
  private child?: ChildProcess
  private base = ""
  private readonly token = randomBytes(24).toString("hex")
  private starting?: Promise<void>
  private cached?: { session: OutpostSession; until: number }
  private deviceId = ""

  private get running(): boolean {
    return Boolean(
      this.child && this.child.exitCode === null && !this.child.killed,
    )
  }

  private async ensure(): Promise<void> {
    if (this.running && this.base) return
    this.starting ??= this.start().finally(() => {
      this.starting = undefined
    })
    await this.starting
  }

  private async start(): Promise<void> {
    const agent = findQuickAgent()
    const port = await freePort()
    const child = spawn(
      agent,
      ["--outpost-only", "--manifest", "desktop", "--port", String(port)],
      {
        env: {
          ...process.env,
          QUICKWORK_BUILD_STAGE: "prod",
          QUICKWORK_CLOUD_MODE: "1",
          QUICKWORK_OUTPOST_PORT: String(port),
          QUICKWORK_PROFILE_STAGE: "prod",
          PYTHONUNBUFFERED: "1",
          PYTHONUTF8: "1",
        },
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      },
    )
    this.child = child
    child.on("exit", () => {
      if (this.child === child) {
        this.child = undefined
        this.base = ""
        this.cached = undefined
      }
    })
    child.on("error", () => undefined)
    // Instance-token contract (Electron's AgentBridge): first stdin line.
    child.stdin?.end(`${this.token}\n`)
    this.base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (!this.running)
        throw new QuickError(503, "Amazon Quick desktop backend exited early")
      try {
        if ((await this.get("/health", 3000)).ok) return
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new QuickError(504, "Amazon Quick desktop backend did not start")
  }

  private async get(pathname: string, timeoutMs = 20_000): Promise<Response> {
    return fetch(`${this.base}${pathname}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  }

  async signedIn(): Promise<boolean> {
    await this.ensure()
    const response = await this.get("/auth/status")
    if (!response.ok) return false
    const status = (await response.json()) as {
      logged_in?: unknown
      user?: unknown
    }
    return Boolean(status.logged_in || status.user)
  }

  async session(fresh = false): Promise<OutpostSession> {
    await this.ensure()
    const now = Date.now() / 1000
    if (!fresh && this.cached && this.cached.until > now + 30)
      return this.cached.session
    const response = await this.get("/auth/sncs-session")
    if (response.status === 401)
      throw new QuickError(
        401,
        "Amazon Quick desktop session expired; sign in to the desktop app again",
      )
    if (!response.ok)
      throw new QuickError(
        502,
        `Amazon Quick desktop backend: HTTP ${response.status}`,
      )
    const session = (await response.json()) as OutpostSession
    if (!session.id_token || !session.ws_host)
      throw new QuickError(401, "Amazon Quick desktop app is not signed in")
    this.cached = { session, until: Number(session.usable_until) || now + 300 }
    return session
  }

  async outpostId(): Promise<string> {
    if (this.deviceId) return this.deviceId
    await this.ensure()
    const response = await this.get("/local/outpost-id")
    const data =
      response.ok ? ((await response.json()) as { outpostId?: unknown }) : {}
    this.deviceId = typeof data.outpostId === "string" ? data.outpostId : ""
    return this.deviceId
  }

  stop(): void {
    const child = this.child
    this.child = undefined
    this.base = ""
    child?.kill()
  }
}

let outpost: Outpost | undefined
/** One desktop backend per proxy process; it serves the desktop's one sign-in. */
export function quickOutpost(): Outpost {
  outpost ??= new Outpost()
  return outpost
}

/** Stop the shared desktop backend, if this process started one. */
export function stopQuickOutpost(): void {
  const current = outpost
  outpost = undefined
  current?.stop()
}
