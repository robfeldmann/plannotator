/**
 * Oh My Pi's launch host (inbox-launch-omp.ts: the Pi launcher with Oh My Pi's flavor) against the fake `omp`
 * (tests/helpers/fake-omp/), never the real one. What each test guards: a start asks Oh My Pi where it keeps the
 * folder's sessions, writes there a session file's header on the id the Inbox picked (named for its thread), and runs
 * `--resume <id>` in the picked folder (home too); a failed start removes that file; a process that ends while the file
 * holds no turn (Stop, Delete) discards it and its lock, so the person's own `omp` with Auto Resume never reopens it, and a
 * reply (or Open in Terminal) writes it again with no note, while one that is gone is written again with a note in the
 * thread; Start in Rex runs
 * `omp --resume <id>` on its file; the model and thinking menus; when Oh My Pi can't say where, it starts on its own id
 * (from `get_state`), named over RPC, and a session it never saved is said plainly instead of started under another id;
 * its extension dialog is answered Cancel under Oh My Pi's name; the row is offered only with `omp` new enough and the
 * extension in Oh My Pi's plugin record (installed or linked, never a dangling link; or its settings), and the not-ready
 * line names the one command; the stopped line; the scratch purge in Oh My Pi's own sessions folder; its folders where
 * its env (PI_CONFIG_DIR, XDG_DATA_HOME) puts them, end to end; the folder question's Auto Resume overlay.
 * Its own ids: a new start that Auto Resume put in an earlier session asks for a new one (or refuses, nothing sent);
 * a resume answered as a newer copy that leads back is taken, one that does not is refused once and not started
 * again; an id that is not one is never taken; a session never saved gets no "your reply continues it"; the article.
 * A small bridge in the test's data dir stands in for the Inbox's.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { InboxLaunchRecord, InboxMessage } from "@plannotator/core/inbox-types";
import { inboxLaunchNotReadyWords } from "@plannotator/core/inbox-launch-ready";
import { resolveInboxLaunch } from "@plannotator/shared/config";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { installFakeOmp } from "../../tests/helpers/fake-omp";
import type { FakePi } from "../../tests/helpers/fake-pi";
import { createAgentEnvironmentFor } from "./inbox-agents";
import type { LaunchHostContext, LaunchLive } from "./inbox-launch-host";
import type { LaunchEnv } from "./inbox-launch-env";
import { createOhMyPiLaunchHost, ompAgentDir, ompPluginInstalled, ompPluginsDirs, ompSessionDirOf, ompSessionsRoot, OMP_STOPPED_NOTE } from "./inbox-launch-omp";
import { piSessionContinues, piSessionProcesses } from "./inbox-launch-pi";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function until<T>(what: string, check: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(25);
  }
}

/** The extension's bridge poll, counted per session (the fake polls as host `pi`). */
function testBridge(dataDir: string) {
  const seen = new Map<string, { polls: number; last: number; plugin: unknown }>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/api/inbox/bridge/poll") return Response.json({});
      const body = (await req.json()) as { session: string; plugin?: unknown };
      const entry = seen.get(body.session) ?? { polls: 0, last: 0, plugin: null };
      seen.set(body.session, entry);
      entry.polls += 1;
      entry.plugin = body.plugin ?? null;
      await Bun.sleep(100);
      entry.last = Date.now();
      return Response.json({ commands: [] });
    },
  });
  mkdirSync(join(dataDir, "inbox"), { recursive: true });
  writeFileSync(join(dataDir, "inbox", "inbox.json"), JSON.stringify({ port: server.port, token: "test" }));
  return {
    seen,
    runStateOf(session: string): LaunchLive | null {
      const entry = seen.get(session);
      return entry && Date.now() - entry.last < 600 ? { busy: false, busySince: null, polls: entry.polls } : null;
    },
    stop: () => server.stop(true),
  };
}

/**
 * `layout`: Oh My Pi's env (relative to the test HOME: `PI_CONFIG_DIR`, and `XDG_DATA_HOME` made with its `omp` folder)
 * and where that puts its plugin record and sessions, as `dirs` relative to HOME.
 */
function setup(config: Parameters<typeof installFakeOmp>[0]["config"] = { noConnect: true }, options: { folderIsHome?: boolean; layout?: { configDir?: string; dataHome?: string; plugins: string; sessions: string } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-launch-omp-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const dataDir = join(root, "data");
  const folder = options.folderIsHome ? home : join(root, "harbor");
  for (const dir of [home, bin, dataDir, folder]) mkdirSync(dir, { recursive: true });
  const layout = options.layout;
  if (layout?.dataHome) mkdirSync(join(home, layout.dataHome, "omp"), { recursive: true });
  const dirs = layout ? { plugins: join(home, layout.plugins), sessions: join(home, layout.sessions) } : undefined;
  const fake: FakePi = installFakeOmp({ bin, state: join(root, "fake-omp"), home, config, dirs });
  const env: Record<string, string> = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    ...(layout?.configDir ? { PI_CONFIG_DIR: layout.configDir } : {}),
    ...(layout?.dataHome ? { XDG_DATA_HOME: join(home, layout.dataHome) } : {}),
  };
  const bridge = testBridge(dataDir);
  const ctx: LaunchHostContext = {
    dataDir,
    homeDir: home,
    platform: "darwin",
    selfCommand: ["plannotator"],
    ownEnv: () => env,
    environment: async () => createAgentEnvironmentFor({ platform: "darwin", homeDir: home, env }),
    shell: () => null,
    loginEnv: async (): Promise<LaunchEnv> => ({ ...env }),
    config: () => resolveInboxLaunch({}),
    launchDir: (id) => join(dataDir, "inbox", "launch", id),
    startLog: () => {},
    displayFolder: (path) => path,
    bridge,
    log: () => {},
  };
  const store = InboxStore.open(dataDir);
  const project = store.ensureProject({ name: "harbor", root: folder });
  const roots = new Map<string, InboxMessage>();
  const host = createOhMyPiLaunchHost(ctx);
  host.permissions({
    store,
    launchDir: ctx.launchDir,
    rootOf: (id) => roots.get(id) ?? null,
    roots: () => [...roots.values()],
    displayFolder: (path) => path,
    host: { stateOf: () => null, readAt: () => 0 },
    onChange: () => {},
  });
  cleanup.push(async () => {
    host.close?.();
    await until("every fake omp to end", () => fake.starts().every((call) => !fake.alive(call.pid)), 4_000).catch(() => fake.stopAll());
    bridge.stop();
    rmSync(root, { recursive: true, force: true });
  });
  let n = 0;
  const started = async () => {
    n += 1;
    const launch: InboxLaunchRecord = { id: `lch_01J0000000000000000000000${n}`, agent: "oh-my-pi", session_ref: null, folder, scratch: false, started_at: new Date().toISOString() };
    mkdirSync(ctx.launchDir(launch.id), { recursive: true });
    const message = store.startPersonThread({ project_id: project.id, body: "Tidy the readme.", to: { host: "oh-my-pi", session: `launch:${launch.id}` }, idempotency_key: `send-${n}`, thread_name: n === 1 ? "Tidy the readme" : `Tidy the readme ${n}`, launch }).message;
    roots.set(launch.id, message);
    const result = await host.start(launch, { name: "Tidy the readme", login: env });
    if (!result.ok) throw new Error(result.text);
    const settled: InboxLaunchRecord = { ...launch, session: result.session, session_ref: result.ref };
    roots.set(launch.id, { ...message, launch: settled });
    return { launch: settled, session: result.session, root: message };
  };
  const agentNotes = (message: InboxMessage) =>
    store
      .threadMessageIds(message.thread_id)
      .map((id) => store.message(id)!)
      .filter((m) => m.author.kind === "agent");
  const names = () => (existsSync(join(fake.state, "names.jsonl")) ? readFileSync(join(fake.state, "names.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { sessionId: string; name: string }) : []);
  const rpc = () => (existsSync(join(fake.state, "rpc.jsonl")) ? readFileSync(join(fake.state, "rpc.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; from: string }) : []);
  /** The Inbox started again: a new host over the same data dir and launches. */
  const restarted = () => {
    const again = createOhMyPiLaunchHost(ctx);
    again.permissions({ store, launchDir: ctx.launchDir, rootOf: (id) => roots.get(id) ?? null, roots: () => [...roots.values()], displayFolder: (path) => path, host: { stateOf: () => null, readAt: () => 0 }, onChange: () => {} });
    cleanup.push(() => again.close?.());
    return again;
  };
  /** A session Oh My Pi saved (its first turn answered), then stopped. */
  const saved = async () => {
    const made = await started();
    await until("the answer in the session file", () => fake.sessionFiles().some((file) => file.endsWith(`_${made.session}.jsonl`) && readFileSync(file, "utf8").includes('"type":"message"')));
    await host.stop(made.session);
    fake.configure({ turnOnStart: false });
    return made;
  };
  /** The session file the person's own `omp --mode rpc` in `folder` opens (not the Inbox's: no Inbox tool), then it ends. */
  const ownOmp = async (): Promise<string> => {
    const proc = Bun.spawn([join(bin, "omp"), "--mode", "rpc"], { cwd: folder, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    proc.stdin.write(`${JSON.stringify({ id: "own", type: "get_state" })}\n`);
    proc.stdin.flush();
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of proc.stdout) {
      text += decoder.decode(chunk);
      const answer = text.split("\n").find((line) => line.includes('"id":"own"'));
      if (answer) {
        proc.stdin.end();
        await proc.exited;
        return (JSON.parse(answer) as { data: { sessionFile: string } }).data.sessionFile;
      }
    }
    throw new Error("the person's omp gave no state");
  };
  return { root, home, folder, fake, host, store, env, bridge, started, agentNotes, names, rpc, restarted, saved, ownOmp };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Oh My Pi can't say where it keeps the folder's sessions: the Inbox starts it on an id of its own. */
const NO_DIR = { dirFail: "Error: no sessions folder" };

describe("Oh My Pi's own session ids (it could not say where it keeps the folder's sessions), against the fake omp", () => {
  test("Auto Resume on: a new start never lands in the earlier conversation; the Inbox asks for a new session and takes that one", async () => {
    const { fake, host, started, saved, names, rpc } = setup({ ...NO_DIR, noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const first = await saved();
    const [firstFile] = fake.sessionFiles();
    const before = readFileSync(firstFile!, "utf8");
    fake.configure({ autoResume: true });
    const second = await started();
    expect(second.session).toMatch(UUID);
    expect(second.session).not.toBe(first.session);
    // It opened the first session, so the Inbox asked for a new one, named that one, and left the first alone.
    expect(rpc()).toEqual([{ type: "new_session", from: first.session }]);
    expect(names().at(-1)).toEqual({ sessionId: second.session, name: "Tidy the readme" });
    expect(readFileSync(firstFile!, "utf8")).toBe(before);
    expect((await host.sessions())(second.session)).toMatchObject({ state: "running" });
  }, 15_000);

  test("Auto Resume on and the new session refused: nothing starts, nothing is sent, and the line says what to do", async () => {
    const { fake, host, saved, env } = setup({ ...NO_DIR, noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const first = await saved();
    fake.configure({ autoResume: true, newSessionCancelled: true });
    const launch: InboxLaunchRecord = { id: "lch_01J00000000000000000000099", agent: "oh-my-pi", session_ref: null, folder: first.launch.folder, scratch: false, started_at: new Date().toISOString() };
    const result = await host.start(launch, { name: "Second", login: env });
    expect(result).toEqual({ ok: false, code: "failed", text: "Oh My Pi reopened an earlier session instead of starting a new one, so nothing was sent. Turn off Auto Resume in Oh My Pi's settings, then try again." });
    await until("that omp ended", () => fake.starts().every((call) => !fake.alive(call.pid)));
  }, 15_000);

  test("a session Oh My Pi never saved: neither stopped line promises a reply continues it", async () => {
    const { fake, host, started, restarted, saved } = setup({ ...NO_DIR, noConnect: true });
    const { launch, session } = await started();
    const pid = fake.starts()[0]!.pid;
    process.kill(pid, "SIGKILL"); // inbox-guard: own child (the test's fake omp, not an Inbox)
    await until("it ended", () => !fake.alive(pid));
    await Bun.sleep(100);
    const unsaved = "Oh My Pi had not saved this session yet, so there is nothing to continue. Start a new Oh My Pi session.";
    expect(host.stoppedNote(launch)).toBe(unsaved);
    expect(restarted().stoppedNote(launch)).toBe(unsaved);
    // One it saved still says a reply continues it.
    fake.configure({ turnOnStart: true, turnError: "401 expired" });
    const kept = await saved();
    expect(restarted().stoppedNote(kept.launch)).toBe(OMP_STOPPED_NOTE);
  }, 15_000);
});

describe("What a resume answers as, and the ids the Inbox takes, against the fake omp", () => {
  test("a resume that answers as a newer copy of the conversation (its header leads back): the thread takes that id", async () => {
    for (const kind of ["continuation", "fork"] as const) {
      const { fake, host, saved } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
      const { launch, session } = await saved();
      fake.configure({ resumeAs: kind });
      const resumed = await host.resume(launch);
      expect(resumed.failure).toBeNull();
      expect(fake.starts().at(-1)!.argv).toEqual(["--mode", "rpc", "--allow-home", "--resume", session]);
      expect(resumed.session).toMatch(UUID);
      expect(resumed.session).not.toBe(session);
      expect((await host.sessions())(resumed.session!)).toMatchObject({ state: "running" });
      // Stop reaches it under its new id.
      await host.stop(resumed.session!);
      expect(fake.starts().every((call) => !fake.alive(call.pid))).toBe(true);
    }
  }, 30_000);

  test("a resume that answers as a session that does not lead back: refused once, and a later reply starts nothing", async () => {
    const { fake, host, saved } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const { launch } = await saved();
    fake.configure({ resumeAs: "stranger" });
    const words = "Oh My Pi opened another session in place of this one, so it can't continue it here. Start a new Oh My Pi session.";
    expect((await host.resume(launch)).failure).toEqual({ code: "failed", text: words });
    expect(fake.starts()).toHaveLength(2);
    await until("that omp ended", () => fake.starts().every((call) => !fake.alive(call.pid)));
    expect((await host.resume(launch)).failure).toEqual({ code: "failed", text: words });
    expect(fake.starts()).toHaveLength(2);
  }, 15_000);

  test("after a resume answered as another session, the stopped line says so, here and after an Inbox restart: never that a reply continues it", async () => {
    const { fake, host, saved, restarted } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const { launch } = await saved();
    fake.configure({ resumeAs: "stranger" });
    const words = "Oh My Pi opened another session in place of this one, so it can't continue it here. Start a new Oh My Pi session.";
    expect((await host.resume(launch)).failure?.text).toBe(words);
    await until("that omp ended", () => fake.starts().every((call) => !fake.alive(call.pid)));
    expect(host.stoppedNote(launch)).toBe(words);
    expect(restarted().stoppedNote(launch)).toBe(words);
  }, 15_000);

  test("a resume that answers as the session another thread here has: refused, and that thread keeps its running session", async () => {
    const { fake, host, saved, started } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const first = await saved();
    const other = await started();
    fake.configure({ resumeAs: "continuation", resumeId: other.session });
    const resumed = await host.resume(first.launch);
    expect(resumed.failure?.text).toBe("Oh My Pi opened another session in place of this one, so it can't continue it here. Start a new Oh My Pi session.");
    expect(resumed.session).toBeUndefined();
    expect((await host.sessions())(other.session)).toMatchObject({ state: "running" });
  }, 15_000);

  test("an id that is not a session id is never taken", async () => {
    const { fake, host, started } = setup({ noConnect: true, stateId: "../../etc --resume x" });
    await expect(started()).rejects.toThrow("It answered something else.");
    await until("that omp ended", () => fake.starts().every((call) => !fake.alive(call.pid)));
  });

  test("an Oh My Pi from an earlier Inbox still on the session: the line reads “An Oh My Pi process”", async () => {
    const { started, restarted } = setup({ noConnect: true });
    const { launch } = await started();
    const result = await restarted().resume(launch);
    expect(result.failure?.text).toMatch(/^An Oh My Pi process from before \(pid \d+\) still runs this session, so it did not start again\.$/);
  });
});

describe("Oh My Pi's session lineage", () => {
  test("a copy leads back through continuationOf or parentSession, copy after copy; a session of no lineage never does", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-omp-lineage-")));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ids = { a: "0190a000-0000-7000-8000-00000000000a", b: "0190a000-0000-7000-8000-00000000000b", c: "0190a000-0000-7000-8000-00000000000c", d: "0190a000-0000-7000-8000-00000000000d" };
    const file = (id: string, header: Record<string, unknown>) => {
      const path = join(dir, `2026-11-25T00-00-00-000Z_${id}.jsonl`);
      writeFileSync(path, `${JSON.stringify({ type: "session", id, cwd: "/srv/harbor", ...header })}\n`);
      return path;
    };
    file(ids.a, {});
    file(ids.b, { continuationOf: ids.a, parentSession: ids.a });
    const c = file(ids.c, { parentSession: ids.b });
    const d = file(ids.d, { parentSession: "/not/an/id.jsonl" });
    expect(piSessionContinues(c, ids.c, ids.a, [dir])).toBe(true);
    expect(piSessionContinues(c, ids.c, ids.b, [dir])).toBe(true);
    expect(piSessionContinues(d, ids.d, ids.a, [dir])).toBe(false);
    // The file must be the session get_state named.
    expect(piSessionContinues(c, ids.d, ids.a, [dir])).toBe(false);
  });

  test("a session id with pattern characters names only itself on a command line", () => {
    const listing = "  4100 1 omp --mode rpc --resume 0190a000X0000-7000-8000-00000000000a\n";
    expect(piSessionProcesses(listing, "0190a000.0000-7000-8000-00000000000a", [], [], "--resume")).toEqual([]);
  });
});

describe("Oh My Pi's launch host, against the fake omp", () => {
  test("start: the Inbox picks the session id, writes its file's header (named for the thread) where Oh My Pi said, and starts it with --resume", async () => {
    const { fake, host, folder, started, names } = setup();
    const { session, launch } = await started();
    expect(session).toMatch(UUID);
    expect(launch.session_ref).toBe(session);
    // Oh My Pi said where it keeps the folder's sessions: a fresh RPC omp there, no extensions, Auto Resume off.
    const [question] = fake.questions();
    expect(question!.cwd).toBe(folder);
    expect(question!.argv).toEqual(expect.arrayContaining(["--mode", "rpc", "--allow-home", "--no-extensions", "--config"]));
    const [call] = fake.starts();
    expect(call!.argv).toEqual(["--mode", "rpc", "--allow-home", "--resume", session]);
    expect(call!.cwd).toBe(folder);
    expect(call!.inboxTool).toBe("1");
    const [file] = fake.sessionFiles();
    expect(file!.endsWith(`_${session}.jsonl`)).toBe(true);
    expect(JSON.parse(readFileSync(file!, "utf8").split("\n")[0]!)).toMatchObject({ type: "session", version: 3, id: session, cwd: folder, title: "Tidy the readme", titleSource: "user" });
    // Named by its header: nothing set over RPC.
    expect(names()).toEqual([]);
    expect((await host.sessions())(session)).toEqual({ status: "idle", state: "running", waitingFor: null });
    expect(host.sessionHost).toBe("pi");
  });

  test("start when Oh My Pi can't say where it keeps the folder's sessions: it picks the id, read from get_state, and the Inbox names the session over RPC", async () => {
    const { fake, started, names } = setup({ ...NO_DIR, noConnect: true });
    const { session } = await started();
    expect(session).toMatch(UUID);
    expect(fake.starts()[0]!.argv).toEqual(["--mode", "rpc", "--allow-home"]);
    expect(names()).toEqual([{ sessionId: session, name: "Tidy the readme" }]);
  });

  test("a start that fails removes the file it wrote (it holds no turn), so Try again writes another", async () => {
    const { fake, host, env, folder } = setup({ noConnect: true, startFail: "Error: no API key" });
    const launch: InboxLaunchRecord = { id: "lch_01J00000000000000000000098", agent: "oh-my-pi", session_ref: null, folder, scratch: false, started_at: new Date().toISOString() };
    mkdirSync(join(folder, "..", "data", "inbox", "launch", launch.id), { recursive: true });
    const result = await host.start(launch, { name: "Tidy the readme", login: env });
    expect(result.ok).toBe(false);
    expect(fake.questions()).toHaveLength(1);
    expect(fake.sessionFiles()).toEqual([]);
  });

  test("Stop before Oh My Pi ever answered: the file it holds no turn in is discarded with its lock, and a reply writes it again on the same id, with no note", async () => {
    const { fake, host, started, agentNotes } = setup({ noConnect: false });
    const { launch, session, root } = await started();
    const [file] = fake.sessionFiles();
    const lock = join(dirname(file!), `.${basename(file!)}.lock.os`);
    // Oh My Pi opened the header the Inbox wrote: its model added, its lock beside it.
    await until("its model in the file and its lock", () => existsSync(lock) && readFileSync(file!, "utf8").includes('"type":"model_change"'));
    await host.stop(session);
    expect(fake.exits().filter((exit) => exit.sessionId === session)).toMatchObject([{ why: "stdin", aborted: true }]);
    await until("the file and its lock discarded", () => !existsSync(file!) && !existsSync(lock));
    // Nothing on disk to copy an attach command for.
    expect(host.attach(launch)).toBeNull();
    const resumed = await host.resume(launch);
    expect(resumed.failure).toBeNull();
    expect(fake.starts()).toHaveLength(2);
    expect(fake.starts()[1]!.argv).toEqual(["--mode", "rpc", "--allow-home", "--resume", session]);
    expect(fake.sessionFiles()).toEqual([file!]);
    expect(JSON.parse(readFileSync(file!, "utf8").split("\n")[0]!)).toMatchObject({ id: session, title: "Tidy the readme" });
    // The question is asked once: the record names the file.
    expect(fake.questions()).toHaveLength(1);
    // An absence: the resume's note, if any, is written as it starts, so a short wait is what can show none came.
    await Bun.sleep(300);
    expect(agentNotes(root).filter((m) => m.body.includes("no memory"))).toEqual([]);
  });

  test("a session file the Inbox discarded is never one the person's own omp reopens with Auto Resume", async () => {
    const { fake, host, started, ownOmp } = setup({ noConnect: false });
    const { launch, session } = await started();
    const [file] = fake.sessionFiles();
    await until("its model in the file", () => readFileSync(file!, "utf8").includes('"type":"model_change"'));
    fake.configure({ autoResume: true });
    await host.stop(session);
    await until("the file discarded", () => !existsSync(file!));
    expect((await ownOmp()).endsWith(`_${session}.jsonl`)).toBe(false);
    // Left on disk (here: written again for a terminal), Auto Resume reopens it, its header having a title (Oh My Pi's isEmptySession).
    host.terminal(launch, false);
    expect(await ownOmp()).toBe(file!);
  });

  test("a session file with a turn in it stays when its process ends, its lock with it", async () => {
    const { fake, host, started } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const { launch, session } = await started();
    const [file] = fake.sessionFiles();
    await until("the answer in the session file", () => readFileSync(file!, "utf8").includes('"type":"message"'));
    await host.stop(session);
    await until("its process ended", () => fake.starts().every((call) => !fake.alive(call.pid)));
    expect(fake.sessionFiles()).toEqual([file!]);
    expect(existsSync(join(dirname(file!), `.${basename(file!)}.lock.os`))).toBe(true);
    expect(host.attach(launch)).toContain(session);
  });

  test("Delete of a thread whose session holds no turn discards its file and lock", async () => {
    const { fake, host, started } = setup({ noConnect: false });
    const { launch, session } = await started();
    const [file] = fake.sessionFiles();
    await until("its lock", () => existsSync(join(dirname(file!), `.${basename(file!)}.lock.os`)));
    await host.stop(session);
    // As the thread's Delete does: stop, then remove.
    const removed = await host.remove(session, launch);
    expect(removed.exitCode).toBe(0);
    expect(readdirSync(dirname(file!))).toEqual([]);
  });

  test("Open in Terminal on a discarded session file writes it again first, so `omp --resume <id>` finds it", async () => {
    const { fake, host, started } = setup({ noConnect: false });
    const { launch, session } = await started();
    const [file] = fake.sessionFiles();
    await host.stop(session);
    await until("the file discarded", () => !existsSync(file!));
    expect(host.terminal(launch, false)).toContain(session);
    expect(JSON.parse(readFileSync(file!, "utf8").split("\n")[0]!)).toMatchObject({ id: session, title: "Tidy the readme" });
  });

  test("a reply after the file the Inbox wrote is gone: written again, and the thread says the session goes on with no memory", async () => {
    const { fake, host, started, agentNotes } = setup({ noConnect: false, turnOnStart: true, turnError: "401 expired" });
    const { launch, session, root } = await started();
    const [file] = fake.sessionFiles();
    await until("the answer in the session file", () => readFileSync(file!, "utf8").includes('"type":"message"'));
    await host.stop(session);
    fake.configure({ turnOnStart: false });
    rmSync(file!);
    const resumed = await host.resume(launch);
    expect(resumed.failure).toBeNull();
    expect(fake.starts()[1]!.argv).toEqual(["--mode", "rpc", "--allow-home", "--resume", session]);
    expect(JSON.parse(readFileSync(file!, "utf8").split("\n")[0]!)).toMatchObject({ id: session, title: "Tidy the readme" });
    const note = await until("the note in the thread", () => agentNotes(root).find((m) => m.body.includes("gone")));
    expect(note.body).toContain("continues with no memory of what came before");
  });

  test("Stop before Oh My Pi ever answered, on an id of its own: it saved no session file, so a reply says there is nothing to continue and starts nothing", async () => {
    const { fake, host, started } = setup({ ...NO_DIR, noConnect: false });
    const { launch, session } = await started();
    await host.stop(session);
    expect(fake.exits()).toMatchObject([{ sessionId: session, why: "stdin", aborted: true }]);
    expect(fake.sessionFiles()).toEqual([]);
    const early = await host.resume(launch);
    expect(early.failure).toEqual({ code: "failed", text: "Oh My Pi had not saved this session yet, so there is nothing to continue. Start a new Oh My Pi session." });
    expect(fake.starts()).toHaveLength(1);
  });

  test("a session Oh My Pi saved: Stop, then a reply resumes that id and file", async () => {
    const { fake, host, started } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const { launch, session } = await started();
    // Its first turn ended (an answer is in the file).
    await until("the answer in the session file", () => fake.sessionFiles().length === 1 && readFileSync(fake.sessionFiles()[0]!, "utf8").includes('"message"'));
    await host.stop(session);
    const resumed = await host.resume(launch);
    expect(resumed.failure).toBeNull();
    expect(fake.starts()).toHaveLength(2);
    expect(fake.starts()[1]!.argv).toEqual(["--mode", "rpc", "--allow-home", "--resume", session]);
    expect(fake.sessionFiles()).toHaveLength(1);
    expect((await host.sessions())(session)).toMatchObject({ state: "running" });
  }, 15_000);

  test("Start in Rex: `omp --resume <id>` in the folder, on the file the Inbox wrote for it, named for the thread", async () => {
    const { fake, host, folder, env } = setup();
    const launch: InboxLaunchRecord = { id: "lch_01J00000000000000000000097", agent: "oh-my-pi", session_ref: null, folder, scratch: false, started_at: new Date().toISOString(), model: "anthropic/claude-sonnet-4-5", effort: "high" };
    mkdirSync(join(folder, "..", "data", "inbox", "launch", launch.id), { recursive: true });
    const made = await host.rexCommand!(launch, { name: "Tidy the readme", login: env, resume: false });
    if ("away" in made || !made.ok) throw new Error("no command");
    expect(made.session).toMatch(UUID);
    expect(made.command).toContain(`'omp' '--resume' '${made.session}' '--model' 'anthropic/claude-sonnet-4-5' '--thinking' 'high'`);
    expect(made.command).not.toContain("--name");
    const [file] = fake.sessionFiles();
    expect(JSON.parse(readFileSync(file!, "utf8").split("\n")[0]!)).toMatchObject({ id: made.session, cwd: folder, title: "Tidy the readme" });
  });

  test("Start in Rex when Oh My Pi can't say where it keeps the folder's sessions: no tab (away), and the background start that follows goes on Oh My Pi's own id", async () => {
    const { fake, host, folder, env } = setup({ ...NO_DIR, noConnect: true });
    const launch: InboxLaunchRecord = { id: "lch_01J00000000000000000000096", agent: "oh-my-pi", session_ref: null, folder, scratch: false, started_at: new Date().toISOString() };
    mkdirSync(join(folder, "..", "data", "inbox", "launch", launch.id), { recursive: true });
    expect(await host.rexCommand!(launch, { name: "Tidy the readme", login: env, resume: false })).toEqual({ away: true });
    expect(fake.sessionFiles()).toEqual([]);
    // The background start that follows: on Oh My Pi's own id.
    const started = await host.start(launch, { name: "Tidy the readme", login: env });
    if (!started.ok) throw new Error(started.text);
    expect(started.session).toMatch(UUID);
  });

  test("the menus: thinking levels from `omp --help`, models from `omp models --json`", async () => {
    const { fake, host } = setup();
    fake.configure({ models: [{ kind: "chat", selector: "anthropic/claude-sonnet-4-5", thinking: ["low", "high"] }, { kind: "image", selector: "openai/gpt-image-1" }] });
    // Read once Oh My Pi is found (its path and version key the lists).
    expect(await host.available()).toMatchObject({ ok: true });
    const choices = await host.choices!();
    expect(choices).toMatchObject({ effort_word: "Thinking", models: ["anthropic/claude-sonnet-4-5"], model_efforts: { "anthropic/claude-sonnet-4-5": ["low", "high"] } });
    expect(choices!.efforts).toContain("high");
  });

  test("an extension dialog (an approval Oh My Pi asks before an action) is answered Cancel, and the thread says so as Oh My Pi", async () => {
    const { fake, started, agentNotes } = setup({ noConnect: true, dialogOnStart: true, dialog: { method: "select", title: "Allow bash: rm -rf build?", options: ["Approve", "Deny"] } });
    const { root, session } = await started();
    expect((await until("the dialog answered", () => fake.dialogs()[0])).response).toMatchObject({ cancelled: true });
    const note = await until("the note in the thread", () => agentNotes(root)[0]);
    expect(note.author).toMatchObject({ kind: "agent", host: "pi", session, name: "Oh My Pi" });
    expect(note.body).toBe("Oh My Pi asked something the Inbox can't show yet (“Allow bash: rm -rf build?”); answered Cancel.");
  });

  test("Oh My Pi's form (how its ask tool asks in RPC mode) is answered Cancel as well, and the thread says so: the session never waits on it", async () => {
    const { fake, started, agentNotes } = setup({ noConnect: true, turnOnStart: true, dialog: { method: "form", title: "Which branch should I use?" } });
    const { root, session } = await started();
    const asked = await until("the form answered", () => fake.dialogs()[0], 5_000);
    expect(asked.response).toMatchObject({ cancelled: true });
    const note = await until("the note in the thread", () => agentNotes(root)[0]);
    expect(note.author).toMatchObject({ kind: "agent", host: "pi", session, name: "Oh My Pi" });
    // A form has no title: the note without one.
    expect(note.body).toBe("Oh My Pi asked something the Inbox can't show yet; answered Cancel.");
  });

  test("the stopped line after an Inbox restart", () => {
    expect(OMP_STOPPED_NOTE).toBe("An Oh My Pi session runs only while the Inbox runs. Your reply continues it.");
  });

  test("offered only with omp new enough and the extension in Oh My Pi's plugin record; the line names the one command", async () => {
    const { fake, host, home } = setup();
    expect(await host.available()).toEqual({ ok: true, version: "19.2.1" });
    fake.setExtension(false);
    const off = await host.available();
    expect(off).toMatchObject({ ok: false, missing: false, code: "plugin_off" });
    // This computer's refusal reads "Oh My Pi can't be started here: <reason>. Nothing was sent."
    expect(off.ok ? "" : `${off.reason}.`).toContain("Run `omp plugin install @plannotator/pi-extension` on this computer, then try again.");
    expect(inboxLaunchNotReadyWords({ agent: "Oh My Pi", code: "plugin_off", machine: null }).fix).toBe("Run `omp plugin install @plannotator/pi-extension` on this computer, then try again.");
    expect(inboxLaunchNotReadyWords({ agent: "Oh My Pi", code: "plugin_off", machine: "fern-api" })).toEqual({
      line: "Oh My Pi isn't ready on fern-api: Plannotator's Pi extension isn't installed there",
      fix: "Run `omp plugin install @plannotator/pi-extension` on fern-api, then try again.",
      command: "omp plugin install @plannotator/pi-extension",
    });
    // Turned off in the lock (`omp plugin disable`): not offered.
    fake.setExtension(true);
    const lock = join(home, ".omp", "plugins", "omp-plugins.lock.json");
    writeFileSync(lock, JSON.stringify({ plugins: { "@plannotator/pi-extension": { version: "0.28.70", enabledFeatures: null, enabled: false } }, settings: {} }));
    expect(await host.available()).toMatchObject({ ok: false, code: "plugin_off" });
    // Listed in its agent dir's settings instead: offered.
    writeFileSync(join(home, ".omp", "agent", "settings.json"), JSON.stringify({ extensions: ["npm:@plannotator/pi-extension"] }));
    expect(await host.available()).toMatchObject({ ok: true });
    fake.configure({ version: "19.1.0" });
    expect(await host.available()).toMatchObject({ ok: false, reason: "Oh My Pi 19.1.0 is older than 19.2.1" });
    fake.setInstalled(false);
    expect(await host.available()).toMatchObject({ ok: false, missing: true, code: "missing" });
  });

  test("a linked plugin (`omp plugin link`: in node_modules, no dependency in package.json) counts; turned off in the lock it does not", async () => {
    const { fake, host, home, root } = setup();
    fake.setExtension(false);
    const plugins = join(home, ".omp", "plugins");
    mkdirSync(join(plugins, "node_modules", "@plannotator"), { recursive: true });
    writeFileSync(join(plugins, "package.json"), JSON.stringify({ name: "omp-plugins", private: true }));
    const checkout = join(root, "pi-extension");
    mkdirSync(checkout);
    symlinkSync(checkout, join(plugins, "node_modules", "@plannotator", "pi-extension"));
    const lock = join(plugins, "omp-plugins.lock.json");
    writeFileSync(lock, JSON.stringify({ plugins: { "@plannotator/pi-extension": { version: "0.29.0", enabled: true } }, settings: {} }));
    expect(ompPluginInstalled(plugins)).toBe(true);
    expect(await host.available()).toMatchObject({ ok: true });
    writeFileSync(lock, JSON.stringify({ plugins: { "@plannotator/pi-extension": { version: "0.29.0", enabled: false } }, settings: {} }));
    expect(ompPluginInstalled(plugins)).toBe(false);
    // A link to a checkout that is gone does not count.
    writeFileSync(lock, JSON.stringify({ plugins: { "@plannotator/pi-extension": { version: "0.29.0", enabled: true } }, settings: {} }));
    rmSync(checkout, { recursive: true });
    expect(ompPluginInstalled(plugins)).toBe(false);
    // Neither listed nor linked: missing.
    rmSync(join(plugins, "node_modules"), { recursive: true });
    rmSync(lock);
    expect(ompPluginInstalled(plugins)).toBe(false);
  });

  test("with the extension missing, no omp runs at all, not even --version", async () => {
    const { fake, host } = setup();
    fake.setExtension(false);
    expect(await host.available()).toMatchObject({ ok: false });
    expect(fake.calls().filter((call) => call.argv.includes("--version"))).toEqual([]);
  });

  test("purge of a scratch folder: the session files in Oh My Pi's own folder for it whose header names it, and their locks", async () => {
    const { fake, host, folder, home, started } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const { session } = await started();
    const [file] = fake.sessionFiles();
    await until("the answer in the session file", () => readFileSync(file!, "utf8").includes('"type":"message"'));
    await host.stop(session);
    // The process got no TMPDIR, so its temp root is /tmp and the folder is named from its absolute path.
    expect(file!.startsWith(ompSessionDirOf(join(home, ".omp", "agent"), folder, home, "/tmp"))).toBe(true);
    expect((await host.purge(folder)).skipped).toBeUndefined();
    expect(existsSync(dirname(file!))).toBe(false);
  }, 15_000);

  test("Oh My Pi's folders where its env puts them: the plugin record makes it ready, the session file goes where it keeps them, and purge finds it", async () => {
    const layouts = [
      // PI_CONFIG_DIR alone: all of it under that folder; this record linked in node_modules with no package.json.
      { configDir: ".local/state/omp", plugins: ".local/state/omp/plugins", sessions: ".local/state/omp/agent/sessions", linked: true },
      // PI_CONFIG_DIR and XDG_DATA_HOME with its `omp` folder (the record a package.json and lock): plugins and sessions under XDG data.
      { configDir: ".local/state/omp", dataHome: ".local/share", plugins: ".local/share/omp/plugins", sessions: ".local/share/omp/sessions", linked: false },
    ];
    for (const { linked, ...layout } of layouts) {
      const { fake, host, folder, started, root } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" }, { layout });
      const plugins = join(root, "home", layout.plugins);
      if (linked) {
        rmSync(join(plugins, "package.json"));
        const checkout = join(root, "pi-extension");
        mkdirSync(checkout);
        mkdirSync(join(plugins, "node_modules", "@plannotator"), { recursive: true });
        symlinkSync(checkout, join(plugins, "node_modules", "@plannotator", "pi-extension"));
      }
      expect(await host.available()).toMatchObject({ ok: true });
      const { session } = await started();
      const [file] = fake.sessionFiles();
      expect(file!.startsWith(join(root, "home", layout.sessions))).toBe(true);
      expect(basename(file!).endsWith(`_${session}.jsonl`)).toBe(true);
      await until("the answer in the session file", () => readFileSync(file!, "utf8").includes('"type":"message"'));
      await host.stop(session);
      expect((await host.purge(folder)).skipped).toBeUndefined();
      expect(fake.sessionFiles()).toEqual([]);
      // With the record elsewhere (the default `~/.omp/plugins`), not ready.
      rmSync(plugins, { recursive: true });
      expect(await host.available()).toMatchObject({ ok: false, code: "plugin_off" });
    }
  }, 30_000);

  test("the folder question runs with Auto Resume off by its overlay: Oh My Pi set to Auto Resume opens no earlier session for it", async () => {
    const { fake, host, started, saved, root } = setup({ noConnect: true, turnOnStart: true, turnError: "401 expired" });
    const first = await saved();
    fake.configure({ autoResume: true });
    const autoResumed = () => (existsSync(join(fake.state, "autoresumed.jsonl")) ? readFileSync(join(fake.state, "autoresumed.jsonl"), "utf8").split("\n").filter(Boolean) : []);
    const second = await started();
    expect(fake.questions()).toHaveLength(2);
    expect(autoResumed()).toEqual([]);
    // The fake honours that overlay: one saying on, and the question opens the earlier session (the second's file,
    // holding no turn, was discarded as it stopped).
    await host.stop(second.session);
    writeFileSync(join(root, "data", "inbox", "omp-fresh-session.yml"), "autoResume: true\n");
    await started();
    expect(autoResumed().map((line) => JSON.parse(line) as { file: string; noExtensions: boolean })).toEqual([{ file: expect.stringContaining(`_${first.session}.jsonl`), noExtensions: true }]);
  }, 15_000);
});

describe("Oh My Pi's folders", () => {
  test("its plugin record under PI_CONFIG_DIR and a profile; XDG data only once that folder exists", () => {
    const env = (values: Record<string, string>) => (name: string) => values[name];
    expect(ompPluginsDirs(env({}), "/home/ada", "linux")).toEqual(["/home/ada/.omp/plugins"]);
    expect(ompPluginsDirs(env({ PI_CONFIG_DIR: ".omp-work", OMP_PROFILE: "quill" }), "/home/ada", "linux")).toEqual(["/home/ada/.omp-work/profiles/quill/plugins"]);
    expect(ompPluginsDirs(env({ XDG_DATA_HOME: "/nowhere-at-all" }), "/home/ada", "linux")).toEqual(["/home/ada/.omp/plugins"]);
  });

  test("its profile, agent dir and sessions root as Oh My Pi resolves them (XDG, `default`, an override a parent's profile set)", () => {
    const env = (values: Record<string, string>) => (name: string) => values[name];
    const xdg = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-omp-xdg-")));
    cleanup.push(() => rmSync(xdg, { recursive: true, force: true }));
    // `default` and an empty OMP_PROFILE are the default profile (an empty one wins over PI_PROFILE).
    expect(ompAgentDir(env({ OMP_PROFILE: "default" }), "/home/ada")).toBe("/home/ada/.omp/agent");
    expect(ompAgentDir(env({ OMP_PROFILE: "", PI_PROFILE: "quill" }), "/home/ada")).toBe("/home/ada/.omp/agent");
    expect(ompAgentDir(env({ PI_PROFILE: "quill" }), "/home/ada")).toBe("/home/ada/.omp/profiles/quill/agent");
    // A PI_CODING_AGENT_DIR that is PI_PROFILE's own agent dir is a parent's profile, not an override.
    expect(ompAgentDir(env({ OMP_PROFILE: "", PI_PROFILE: "quill", PI_CODING_AGENT_DIR: "/home/ada/.omp/profiles/quill/agent" }), "/home/ada")).toBe("/home/ada/.omp/agent");
    expect(ompAgentDir(env({ PI_CODING_AGENT_DIR: "/srv/agent" }), "/home/ada")).toBe("/srv/agent");
    // Sessions: under the agent dir, until $XDG_DATA_HOME/omp exists (no `agent/` there); never with an override.
    expect(ompSessionsRoot(env({ XDG_DATA_HOME: xdg }), "/home/ada", "linux")).toBe("/home/ada/.omp/agent/sessions");
    mkdirSync(join(xdg, "omp", "profiles", "quill"), { recursive: true });
    expect(ompSessionsRoot(env({ XDG_DATA_HOME: xdg }), "/home/ada", "linux")).toBe(join(xdg, "omp", "sessions"));
    expect(ompSessionsRoot(env({ XDG_DATA_HOME: xdg }), "/home/ada", "win32")).toBe("/home/ada/.omp/agent/sessions");
    expect(ompSessionsRoot(env({ XDG_DATA_HOME: xdg, PI_CODING_AGENT_DIR: "/srv/agent" }), "/home/ada", "linux")).toBe("/srv/agent/sessions");
    expect(ompSessionsRoot(env({ XDG_DATA_HOME: xdg, OMP_PROFILE: "quill" }), "/home/ada", "darwin")).toBe(join(xdg, "omp", "profiles", "quill", "sessions"));
    expect(ompPluginsDirs(env({ XDG_DATA_HOME: xdg, OMP_PROFILE: "quill" }), "/home/ada", "darwin")[0]).toBe(join(xdg, "omp", "profiles", "quill", "plugins"));
  });

  test("its sessions folder names: under the temp root, under home, anywhere else", () => {
    const agent = "/home/ada/.omp/agent";
    expect(ompSessionDirOf(agent, "/home/ada/code/ledger", "/home/ada", "/tmp-root-that-is-not-there")).toBe(`${agent}/sessions/-code-ledger`);
    expect(ompSessionDirOf(agent, "/home/ada", "/home/ada", "/tmp-root-that-is-not-there")).toBe(`${agent}/sessions/-`);
    expect(ompSessionDirOf(agent, "/srv/quill-docs", "/home/ada", "/tmp-root-that-is-not-there")).toBe(`${agent}/sessions/--srv-quill-docs--`);
    expect(ompSessionDirOf(agent, "/tmp-root-that-is-not-there/x/y", "/home/ada", "/tmp-root-that-is-not-there")).toBe(`${agent}/sessions/-tmp-x-y`);
  });
});
