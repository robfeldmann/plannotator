/**
 * Oh My Pi as a `LaunchHost`: "New Oh My Pi session" in compose's To (#3443). Oh My Pi (`omp`) is built on Pi and
 * loads Plannotator's Pi extension through its Pi compatibility layer, so it is the Pi launcher (inbox-launch-pi.ts)
 * with its own flavor: the same process the Inbox owns (`omp --mode rpc`, stdin held open; RPC mode ends when stdin
 * closes), the same RPC (`get_state`, `abort`, the extension's dialogs answered Cancel), Stop, one writer per session
 * and Open in Terminal's hand-off. Its sessions poll this Inbox as host `pi` (`plugin.host: "oh-my-pi"`), so the
 * root's `to.host` is `pi` (`sessionHost`) and the window names them Oh My Pi from the launch and the runtime.
 *
 * What differs:
 * - Oh My Pi takes no session id on argv, so the Inbox writes the session's file before the first start: it asks Oh My
 *   Pi where it keeps the folder's sessions (`ompSessionDirFor`: an `omp --mode rpc --no-extensions` with Auto Resume
 *   off by a `--config` overlay answers `get_state` with the file it would write, and writes none), writes there the
 *   header alone (the id the Inbox picked, the folder, the thread's name as `title`), and starts
 *   `omp --mode rpc --resume <id>`, which opens that file as the session, named. A reply before its first answer reopens
 *   the same file; one that is gone is written again, and the thread says the session goes on with no memory of what
 *   came before. While the file holds no turn, each start names it for the thread; a first start that failed removes it.
 * - When that question fails, it starts on an id of its own instead, read from `get_state`, and the thread's name is set
 *   over RPC (`set_session_name`). Then a new start must be a new session: with its Auto Resume setting on, Oh My Pi
 *   reopens the newest session in the folder (in RPC mode too), so the Inbox asks it for a new one (RPC `new_session`)
 *   and refuses, with nothing sent, when it still is not new. Such a session stopped before it ever answered has no
 *   file, so nothing to continue: the restart says so instead of starting an empty one under another id.
 * - `--resume <id>` may answer as a newer copy of the conversation (another id): the thread moves to it when its
 *   header leads back to the thread's session, and is refused once, for good, when it does not.
 * - The extension is read from Oh My Pi's plugin record: the plugins folder's `package.json` lists the package in
 *   `dependencies` (`omp plugin install`), or its `node_modules` holds it (`omp plugin link` links a checkout there and
 *   lists no dependency), and `omp-plugins.lock.json` does not turn it off. A `settings.json` `extensions` entry in its
 *   agent dir counts too.
 * - `--allow-home`: Oh My Pi moves a session started in the home folder to a temp folder; the Inbox starts it where
 *   the person picked.
 * - The menus: the thinking levels from `omp --help`, the models from `omp models --json` (each with its own levels).
 * - Start in Rex: `omp --resume <id>` in a Rex tab, on the file the Inbox wrote for it.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseOmpChoices } from "@plannotator/core/inbox-launch-choice";
import { INBOX_OMP_EXTENSION_INSTALL } from "@plannotator/core/inbox-launch-ready";
import { LAUNCH_CHOICES_RUN_MS } from "./inbox-launch-choice";
import type { LaunchEnv } from "./inbox-launch-env";
import { createPiLaunchHost, piExtensionListed, piStoppedNote, type PiLaunchFlavor } from "./inbox-launch-pi";
import type { LaunchHost, LaunchHostContext } from "./inbox-launch-host";

export const OMP = "oh-my-pi" as const;
export const OMP_NAME = "Oh My Pi";
/** The Oh My Pi this was built and checked against (its RPC `get_state`, `set_session_name`, `--resume <id>`). */
export const OMP_LAUNCH_MIN_VERSION = "19.2.1";
/** The extension's package, as Oh My Pi's plugin record names it. */
const EXTENSION = "@plannotator/pi-extension";
/**
 * Why it can't start here, as this computer's refusal puts it ("Oh My Pi can't be started here: <this>. Nothing was
 * sent."): the same fix a linked machine's line gives (`inboxLaunchNotReadyWords`, `plugin_off`).
 */
export const OMP_NOT_INSTALLED = `Plannotator's Pi extension isn't installed for it. Run \`${INBOX_OMP_EXTENSION_INSTALL}\` on this computer, then try again`;
/** The stopped line after an Inbox restart. */
export const OMP_STOPPED_NOTE = piStoppedNote(OMP_NAME);

type Env = (name: string) => string | undefined;

/**
 * A profile name as Oh My Pi takes it (utils dirs.ts `normalizeProfileName`): trimmed; "" and "default" are the
 * default profile; one it would refuse counts as the default too, as its startup reads it (`readProfileFromEnvSafe`).
 */
function ompProfileName(value: string | undefined): string | undefined {
  const name = value?.trim();
  if (!name || name === "default" || name.endsWith(".") || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) return undefined;
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name) ? undefined : name;
}

/** The profile in use: `OMP_PROFILE` when it is set at all (even empty: the default), else `PI_PROFILE` (dirs.ts `resolveProfileEnv`). */
function ompProfile(env: Env): string | undefined {
  const omp = env("OMP_PROFILE");
  return ompProfileName(omp !== undefined ? omp : env("PI_PROFILE"));
}

/** `~/<PI_CONFIG_DIR or .omp>`, and `/profiles/<name>` under it for a profile: Oh My Pi's config root. */
function ompConfigRoot(env: Env, home: string, profile = ompProfile(env)): string {
  const root = join(home, env("PI_CONFIG_DIR") || ".omp");
  return profile ? join(root, "profiles", profile) : root;
}

/**
 * Oh My Pi's agent dir: `<config root>/agent`, or in the default profile `PI_CODING_AGENT_DIR` unless that is the agent dir
 * `PI_PROFILE` derives (a parent's profile, passed down: dirs.ts `resolvePreProfileAgentDir`).
 */
export function ompAgentDir(env: Env, home: string): string {
  const profile = ompProfile(env);
  if (profile) return join(ompConfigRoot(env, home, profile), "agent");
  const override = env("PI_CODING_AGENT_DIR");
  const piProfile = ompProfileName(env("PI_PROFILE"));
  if (override && !(piProfile && override === join(ompConfigRoot(env, home, piProfile), "agent"))) return resolve(override);
  return join(ompConfigRoot(env, home), "agent");
}

/**
 * Oh My Pi's XDG data root (dirs.ts `DirResolver`), or null: on macOS and Linux, with its agent dir the default one,
 * `$XDG_DATA_HOME/omp` (a profile's `$XDG_DATA_HOME/omp/profiles/<name>`) once that folder exists.
 */
function ompXdgData(env: Env, home: string, platform: NodeJS.Platform): string | null {
  const xdg = env("XDG_DATA_HOME");
  if (!xdg || (platform !== "darwin" && platform !== "linux")) return null;
  const profile = ompProfile(env);
  if (ompAgentDir(env, home) !== join(ompConfigRoot(env, home, profile), "agent")) return null;
  const root = profile ? join(xdg, "omp", "profiles", profile) : join(xdg, "omp");
  return existsSync(root) ? root : null;
}

/** Where `omp plugin install` keeps its record (dirs.ts `getPluginsDir`): `<XDG data root>/plugins`, else `<config root>/plugins`. */
export function ompPluginsDirs(env: Env, home: string, platform: NodeJS.Platform = process.platform): string[] {
  const xdg = ompXdgData(env, home, platform);
  return [...(xdg ? [join(xdg, "plugins")] : []), join(ompConfigRoot(env, home), "plugins")];
}

/** Oh My Pi's sessions root (dirs.ts `getSessionsDir`): `<XDG data root>/sessions` (XDG drops the `agent/`), else `<agent dir>/sessions`. */
export function ompSessionsRoot(env: Env, home: string, platform: NodeJS.Platform = process.platform): string {
  const xdg = ompXdgData(env, home, platform);
  return xdg ? join(xdg, "sessions") : join(ompAgentDir(env, home), "sessions");
}

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * Whether Oh My Pi's plugin record in `dir` has Plannotator's Pi extension: `package.json` lists it in `dependencies`
 * (`bun install <spec>` there, as `omp plugin install` runs it), or `node_modules` holds it (`omp plugin link` links a
 * checkout there and adds no dependency), and `omp-plugins.lock.json` does not turn it off (`plugins[name].enabled:
 * false`, `omp plugin disable`).
 */
export function ompPluginInstalled(dir: string): boolean {
  const deps = readJson(join(dir, "package.json"))?.dependencies;
  let linked = false;
  try {
    linked = statSync(join(dir, "node_modules", ...EXTENSION.split("/"))).isDirectory();
  } catch {}
  if (!linked && (!deps || typeof deps !== "object" || !Object.hasOwn(deps, EXTENSION))) return false;
  const lock = readJson(join(dir, "omp-plugins.lock.json"))?.plugins as Record<string, { enabled?: unknown }> | undefined;
  return lock?.[EXTENSION]?.enabled !== false;
}

/**
 * Oh My Pi's default sessions folder for `cwd` (its `computeDefaultSessionDir`): under the temp root `-tmp-<relative>`,
 * under home `-<relative>`, anywhere else `--<absolute>--`, each separator a `-`.
 */
export function ompSessionDirOf(agentDir: string, cwd: string, home: string, temp: string = tmpdir()): string {
  return ompSessionDirIn(join(agentDir, "sessions"), cwd, home, temp);
}

/** The same folder under a sessions root (`ompSessionsRoot`). */
export function ompSessionDirIn(sessionsRoot: string, cwd: string, home: string, temp: string = tmpdir()): string {
  const at = resolve(cwd);
  // Oh My Pi compares canonical paths (links resolved), so the roots are taken as they really are.
  const real = (dir: string) => {
    try {
      return realpathSync(dir);
    } catch {
      return resolve(dir);
    }
  };
  const within = (root: string) => {
    const rel = relative(real(root), at);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) ? rel : null;
  };
  const encode = (prefix: string, rel: string) => {
    const encoded = rel.replace(/[/\\:]/g, "-");
    return encoded ? (prefix.endsWith("-") ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
  };
  const inTemp = within(temp);
  const inHome = within(home);
  const name = inTemp !== null ? encode("-tmp", inTemp) : inHome !== null ? encode("-", inHome) : `--${at.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolve(sessionsRoot), name);
}

/** A new session's file as Oh My Pi writes one, its header alone: `--resume <id>` opens it as `session` in `folder`, named `name`. */
export function ompSessionHeader(session: string, folder: string, name: string, at = new Date()): string {
  return `${JSON.stringify({ type: "session", version: 3, id: session, timestamp: at.toISOString(), cwd: resolve(folder), title: name.trim() || "Inbox", titleSource: "user" })}\n`;
}

/** A session file's name as Oh My Pi gives one (`2026-11-20T03-39-32-916Z_<id>.jsonl`). */
export function ompSessionFileName(session: string, at = new Date()): string {
  return `${at.toISOString().replace(/[:.]/g, "-")}_${session}.jsonl`;
}

/**
 * Whether a session file holds no turn yet (no `message` entry): the header the Inbox wrote, and at most what Oh My Pi
 * adds as it opens one (its model and thinking level). Such a file can be renamed, or removed, with nothing lost.
 */
export function ompSessionUnused(text: string): boolean {
  return text.split("\n").every((line) => {
    if (!line.trim()) return true;
    try {
      const entry: unknown = JSON.parse(line);
      return !(entry && typeof entry === "object" && "type" in entry && entry.type === "message");
    } catch {
      return false;
    }
  });
}

/** A session file that holds no turn yet, its header's title now `name`; null for one that holds a turn (it keeps its name). */
export function ompSessionRenamed(text: string, name: string): string | null {
  if (!ompSessionUnused(text)) return null;
  const at = text.indexOf("\n");
  let header: unknown;
  try {
    header = JSON.parse(at < 0 ? text : text.slice(0, at));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session") return null;
  return `${JSON.stringify({ ...header, title: name.trim() || "Inbox", titleSource: "user" })}${at < 0 ? "\n" : text.slice(at)}`;
}

/** The folder of the session file in an RPC `get_state` answer (one stdout line) to request `id`, or null. */
export function ompSessionDirOfState(line: string, id: string): string | null {
  try {
    const event = JSON.parse(line) as { type?: unknown; id?: unknown; success?: unknown; data?: { sessionFile?: unknown } };
    if (event.type !== "response" || event.id !== id || event.success !== true) return null;
    return typeof event.data?.sessionFile === "string" ? dirname(event.data.sessionFile) : null;
  } catch {
    return null;
  }
}

/** How long Oh My Pi may take to say where it keeps a folder's sessions. */
const OMP_DIR_MS = 30_000;

/**
 * The folder Oh My Pi keeps `folder`'s sessions in, as it says it: a fresh RPC `omp` there (no extensions, Auto Resume
 * off by `overlay`) answers `get_state` with the session file it would write. It writes none (only the folder), then
 * ends. It does start the person's MCP servers (Oh My Pi has no switch for them), and they end with it. No answer naming
 * a file within `timeoutMs` (or it ended first): it throws, with its last stderr line.
 */
export async function ompSessionDirFor(path: string, folder: string, env: LaunchEnv, overlay: string, timeoutMs = OMP_DIR_MS): Promise<string> {
  const argv = [path, "--mode", "rpc", "--allow-home", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--offline", "--config", overlay];
  // In a process group of its own: its MCP servers end with it, never left behind by the kill below.
  const proc = Bun.spawn(argv, { cwd: folder, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, detached: process.platform !== "win32" });
  const signal = (name: NodeJS.Signals) => {
    try {
      if (process.platform === "win32") proc.kill(name);
      else process.kill(-proc.pid, name);
    } catch {
      // The group has ended already.
    }
  };
  const id = "inbox-session-dir";
  const stdin = proc.stdin as { write(text: string): void; flush?(): void; end(): void };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signal("SIGKILL");
  }, timeoutMs);
  let stderr = "";
  const stderrRead = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) stderr = `${stderr}${decoder.decode(chunk, { stream: true })}`.slice(-4000);
    } catch {}
  })();
  try {
    stdin.write(`${JSON.stringify({ type: "get_state", id })}\n`);
    stdin.flush?.();
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const dir = ompSessionDirOfState(buffer.slice(0, at), id);
        buffer = buffer.slice(at + 1);
        if (dir) return dir;
      }
    }
  } catch {
    // The pipe closed: said below.
  } finally {
    clearTimeout(timer);
    try {
      stdin.end();
    } catch {}
    // Its stdin closed, it ends on its own; whatever of its group is left then goes (SIGKILL after 2 s if it is still up).
    void Promise.race([proc.exited.then(() => "SIGTERM" as const), Bun.sleep(2_000).then(() => "SIGKILL" as const)]).then(signal);
  }
  // Ended (or killed) with no answer: what it said on the way out.
  await Promise.race([stderrRead, Bun.sleep(1_000)]);
  const said = stderr.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 200);
  const why = said ?? (timedOut ? `no answer within ${Math.round(timeoutMs / 1000)} s` : null);
  throw new Error(why ? `Oh My Pi did not say where it keeps this folder's sessions: ${why}` : "Oh My Pi did not say where it keeps this folder's sessions");
}

/** Whether `file` is named as Oh My Pi names `session`'s file (`<stamp>_<session>.jsonl`): nothing else is ever removed. */
const ompSessionFileOf = (file: string, session: string) => basename(file).endsWith(`_${session}.jsonl`) && /^[\dT-]+Z_/.test(basename(file));

/** Oh My Pi's flavor of the Pi launcher; `dataDir` holds the overlay that keeps Auto Resume off for the folder question. */
export function ompFlavor(dataDir: string): PiLaunchFlavor {
  const overlay = () => {
    const file = join(dataDir, "inbox", "omp-fresh-session.yml");
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "autoResume: false\n");
    }
    return file;
  };
  /** A new session's file, its header alone (never over one that is there). */
  const writeHeader = (file: string, session: string, folder: string, name: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ompSessionHeader(session, folder, name), { flag: "wx", mode: 0o600 });
  };
  return {
    agent: OMP,
    name: OMP_NAME,
    bin: "omp",
    minVersion: OMP_LAUNCH_MIN_VERSION,
    shellNames: ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "XDG_DATA_HOME", "TMPDIR"],
    ids: "agent",
    argv: (path, session, _name, choice) => [path, "--mode", "rpc", "--allow-home", ...(session ? ["--resume", session] : []), ...choice],
    // `--session` and `-r` are its other names for `--resume`.
    sessionFlag: "--resume|--session|-r",
    terminalArgs: (session) => ["omp", "--resume", session],
    agentDir: ompAgentDir,
    extension: (env, home, agentDir) => {
      if (ompPluginsDirs(env, home).some(ompPluginInstalled)) return { ok: true };
      let settings: string | null = null;
      try {
        settings = readFileSync(join(agentDir, "settings.json"), "utf8");
      } catch {}
      return piExtensionListed(settings) ? { ok: true } : { ok: false, reason: OMP_NOT_INSTALLED, code: "plugin_off" };
    },
    // Its temp root is the one its process sees: the login's TMPDIR, else /tmp (the folder's header decides what goes).
    // Under its sessions root, which XDG may move (`ompSessionsRoot`).
    sessionDirs: (_agentDir, cwd, home, env) => {
      const root = ompSessionsRoot(env, home);
      return [...new Set([env("TMPDIR"), tmpdir(), "/tmp"].filter((t): t is string => !!t).map((temp) => ompSessionDirIn(root, cwd, home, temp)))];
    },
    // Help with no `--thinking` means no menu.
    async choices(e, path) {
      const help = await e.run([path, "--help"], { timeoutMs: LAUNCH_CHOICES_RUN_MS, outputCap: 1 << 20 });
      if (help.exitCode !== 0 || help.timedOut || !/--thinking[= ]</.test(help.stdout)) return null;
      const models = await e.run([path, "models", "--json"], { timeoutMs: LAUNCH_CHOICES_RUN_MS, outputCap: 4 << 20 });
      return parseOmpChoices(help.stdout, models.exitCode === 0 && !models.timedOut ? models.stdout : null);
    },
    /**
     * The session's file: the known one, else a new one in the folder Oh My Pi says it keeps the launch folder's
     * sessions in. Written with its header alone when it is not there (a first start, or a file that is gone); named
     * `name` while it holds no turn.
     */
    async prepare({ path, folder, session, name, env, file }) {
      const at = file ?? join(await ompSessionDirFor(path, folder, env, overlay()), ompSessionFileName(session));
      if (existsSync(at)) {
        const renamed = ompSessionRenamed(readFileSync(at, "utf8"), name);
        if (renamed !== null) writeFileSync(at, renamed);
        return at;
      }
      writeHeader(at, session, folder, name);
      return at;
    },
    restore(file, session, folder, name) {
      if (!existsSync(file)) writeHeader(file, session, folder, name);
    },
    /** The file and the lock Oh My Pi keeps beside it (`.<name>.lock.os`), only while the file holds no turn. */
    discard(file) {
      const session = /_([0-9a-f-]{36})\.jsonl$/i.exec(basename(file))?.[1];
      if (!session || !ompSessionFileOf(file, session)) return false;
      try {
        if (existsSync(file) && !ompSessionUnused(readFileSync(file, "utf8"))) return false;
        rmSync(file, { force: true });
        rmSync(join(dirname(file), `.${basename(file)}.lock.os`), { force: true });
        return true;
      } catch {
        // Unreadable: left as it is.
        return false;
      }
    },
  };
}

/** Oh My Pi's host: the Pi launcher with its flavor, its sessions polling as host `pi`. */
export function createOhMyPiLaunchHost(ctx: LaunchHostContext, options: Parameters<typeof createPiLaunchHost>[1] = {}): LaunchHost {
  return { ...createPiLaunchHost(ctx, options, ompFlavor(ctx.dataDir)), sessionHost: "pi" };
}
