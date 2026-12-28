// Black-box tests of the socket daemon, `taskd wait` and `taskd mcp`.
// Run: TASKD_BIN=/path/to/taskd_blood bun test contract
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.TASKD_BIN!;
const dir = mkdtempSync(join(tmpdir(), "taskd-"));
const envFor = (name: string) => ({
  ...process.env, TASKD_SOCKET: join(dir, `${name}.sock`), XDG_STATE_HOME: join(dir, name), CLAUDE_CODE_SESSION_ID: "sess",
});
const env = envFor("main");
const sock = env.TASKD_SOCKET;
let daemon: ReturnType<typeof Bun.spawn>;

function raw(line: string, path = sock): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const s = connect(path, () => s.write(line));
    s.on("data", (d) => (got += d)).on("end", () => resolve(got)).on("error", reject);
  });
}
const ask = async (req: object, path = sock): Promise<any> => JSON.parse(await raw(JSON.stringify(req) + "\n", path));
const run = (cmd: string, rest: object = {}) => ask({ op: "run", cmd, ...rest });
const wait = async (id: string): Promise<string> => (await ask({ op: "wait", task_id: id })).frame;
const cli = async (args: string[], e: object = env, stdin = "") => {
  const p = Bun.spawn([bin, ...args], { env: e as any, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};
async function start(e: any) {
  const p = Bun.spawn([bin], { env: e, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 200; i++) {
    if (await ask({ op: "health" }, e.TASKD_SOCKET).then(() => true, () => false)) return p;
    await Bun.sleep(10);
  }
  throw new Error("daemon did not start");
}

beforeAll(async () => { daemon = await start(env); });
afterAll(async () => {
  daemon.kill();
  await daemon.exited;
  rmSync(dir, { recursive: true, force: true });
});

test("only the owner may open the socket", () => {
  expect(statSync(sock).mode & 0o777).toBe(0o600);
});

test("run answers with a running summary", async () => {
  const t = await run("sleep 0.1", { cwd: "/tmp", label: "a/b" });
  expect(t).toMatchObject({ label: "a/b", status: "running", rc: null, cmd: "sleep 0.1", cwd: "/tmp", duration_s: 0 });
  expect(t.task_id).toMatch(/^[0-9a-f]{8}$/);
  expect(t.log_path).toBe(`${env.XDG_STATE_HOME}/taskd/logs/${t.task_id}-a_b.log`);
  const d = await run("true --x");
  expect([d.label, d.cwd]).toEqual(["true", process.env.HOME]);
});

test("every waiter gets the frame, late ones at once", async () => {
  const t = await run("sleep 0.3; echo out; echo err >&2; exit 7", { label: "x", notify_tail: 1 });
  const want = `[taskd] x FAILED rc=7 in 0s (task ${t.task_id}) log=${t.log_path}\n--- last 1 lines ---\nerr`;
  expect(await Promise.all([wait(t.task_id), wait(t.task_id), wait(t.task_id)])).toEqual([want, want, want]);
  expect(await wait(t.task_id)).toBe(want);
});

test("status, logs and sessions", async () => {
  const t = await run("printf 'a\\nb\\nc'", { session_id: "s1" });
  await wait(t.task_id);
  const s = await ask({ op: "status", task_id: t.task_id });
  expect(s).toMatchObject({ status: "exited", rc: 0, pid: t.pid });
  expect(await ask({ op: "logs", task_id: t.task_id, tail: 2 })).toEqual({ ...s, lines: ["b", "c"] });
  expect((await ask({ op: "status", session_id: "s1" })).tasks).toHaveLength(1);
  expect((await ask({ op: "status", session_id: "nobody" })).tasks).toHaveLength(0);
  expect((await ask({ op: "status" })).tasks.length).toBeGreaterThan(1);
});

test("kill takes the whole group down, rc becomes null", async () => {
  const t = await run("sleep 300 & echo $!; wait", { label: "k" });
  await Bun.sleep(200);
  const grandchild = Number((await ask({ op: "logs", task_id: t.task_id })).lines[0]);
  const done = wait(t.task_id);
  await ask({ op: "kill", task_id: t.task_id });
  expect(await done).toContain("k FAILED rc=?");
  await Bun.sleep(100);
  expect(() => process.kill(grandchild, 0)).toThrow();
});

test("errors", async () => {
  for (const op of ["status", "logs", "kill", "wait"])
    expect(await ask({ op, task_id: "nope" })).toEqual({ error: "unknown task nope" });
  expect((await run("true", { cwd: "/does/not/exist" })).error).toStartWith("spawn failed: ");
  expect((await ask({ op: "run" })).error).toBe("missing field `cmd`");
  expect((await ask({ op: "dance" })).error).toBe("unknown op dance");
  expect(JSON.parse(await raw("{bad\n")).error).toStartWith("bad request");
});

test("a request may arrive in pieces; a silent client blocks nobody", async () => {
  const idle: Socket = connect(sock);
  let got = "";
  const slow = connect(sock);
  slow.on("data", (d) => (got += d));
  slow.write('{"op":"hea');
  await Bun.sleep(50);
  expect((await ask({ op: "health" })).ok).toBe(true);
  slow.write('lth"}\n');
  await Bun.sleep(50);
  expect(JSON.parse(got).ok).toBe(true);
  idle.destroy();
});

test("a client that stops reading a big reply blocks nobody and still gets it whole", async () => {
  const t = await run("for i in $(seq 200); do printf '%01200d\\n' $i; done");
  await wait(t.task_id);
  const s = connect(sock);
  let got = "";
  s.pause();
  s.write(JSON.stringify({ op: "logs", task_id: t.task_id, tail: 1000 }) + "\n");
  await Bun.sleep(100);
  expect((await ask({ op: "health" })).ok).toBe(true);
  await new Promise((done) => s.on("data", (d) => (got += d)).on("end", done).resume());
  expect(JSON.parse(got).lines.at(-1)).toBe("200".padStart(1200, "0"));
});

test("a waiter that leaves is forgotten", async () => {
  const t = await run("sleep 0.6");
  const s = connect(sock);
  s.write(JSON.stringify({ op: "wait", task_id: t.task_id }) + "\n");
  await Bun.sleep(100);
  expect((await ask({ op: "health" })).waiting).toBe(1);
  s.destroy();
  await Bun.sleep(100);
  expect((await ask({ op: "health" })).waiting).toBe(0);
  await wait(t.task_id);
});

test("taskd wait prints the frame", async () => {
  const t = await run("sleep 0.2; echo hi", { label: "w" });
  const r = await cli(["wait", t.task_id]);
  expect(r.code).toBe(0);
  expect(r.out).toStartWith("[taskd] w ok rc=0");
  expect(r.out).toEndWith("--- last 1 lines ---\nhi\n");
  const bad = await cli(["wait", "nope"]);
  expect([bad.code, bad.out]).toEqual([1, '[taskd] cannot wait for task nope: {"error":"unknown task nope"}\n']);
});

test("a second daemon refuses to start and leaves the first alone", async () => {
  expect((await cli([])).code).toBe(1);
  expect((await ask({ op: "health" })).pid).toBe(daemon.pid);
});

test("when the daemon dies, waiters say so, and the next one starts over the stale socket", async () => {
  const e = envFor("dying");
  const first = await start(e);
  const t = await ask({ op: "run", cmd: "sleep 1" }, e.TASKD_SOCKET);
  const waiting = cli(["wait", t.task_id], e);
  await Bun.sleep(100);
  first.kill("SIGKILL");
  const r = await waiting;
  expect(r.code).toBe(1);
  expect(r.out).toStartWith(`[taskd] lost the daemon, outcome of task ${t.task_id} is unknown`);
  expect(existsSync(e.TASKD_SOCKET)).toBe(true);
  const second = await start(e);
  second.kill();
  await second.exited;
});

const rpc = (id: number, method: string, params?: object) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
const call = (id: number, name: string, args?: object) => rpc(id, "tools/call", { name, arguments: args });
const mcp = async (lines: string, e: object = env) =>
  (await cli(["mcp"], e, lines)).out.trimEnd().split("\n").map((l) => JSON.parse(l));

test("mcp: handshake, tool list and protocol errors", async () => {
  const [init, list, ping, method, tool, args, parse] = await mcp(
    rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }) +
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' +
    rpc(2, "tools/list") + rpc(3, "ping") + rpc(4, "nope") + call(5, "nope", {}) + call(6, "task_run", { cmd: 5 }) + "{bad\n");
  expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "taskd" }, capabilities: { tools: {} } });
  expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(["task_kill", "task_logs", "task_run", "task_status"]);
  expect(ping).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  expect(method.error.code).toBe(-32601);
  expect(tool.error.code).toBe(-32602);
  expect(args.result.isError).toBe(true);
  expect([parse.id, parse.error.code]).toEqual([null, -32700]);
});

test("mcp: a string id comes back as it was", async () => {
  const [r] = await mcp('{"jsonrpc":"2.0","id":"a\\"b","method":"ping"}\n');
  expect(r.id).toBe('a"b');
});

test("mcp: starts the daemon, runs a task, and wait_cmd works in a bare shell", async () => {
  const e = envFor("it's auto");
  const [a, st] = await mcp(call(1, "task_run", { cmd: "sleep 0.3; pwd; exit 3", label: "m", cwd: "/tmp" }) + call(2, "task_status"), e);
  const started = JSON.parse(a.result.content[0].text);
  expect(Object.keys(started)).toEqual(["task_id", "label", "log_path", "wait_cmd", "instruction"]);
  expect(st.result.structuredContent.body.tasks).toHaveLength(1);
  const sh = Bun.spawn(["bash", "-c", started.wait_cmd], { env: { PATH: process.env.PATH }, stdout: "pipe" });
  expect(await new Response(sh.stdout).text()).toContain("m FAILED rc=3");
  expect(started.wait_cmd).toContain("exec ");
  const [logs, none] = await mcp(call(1, "task_logs", { task_id: started.task_id }) + call(2, "task_kill", { task_id: "zz" }), e);
  expect(logs.result.structuredContent.body.lines).toEqual(["/tmp"]);
  expect(none.result).toMatchObject({ isError: true, content: [{ text: "unknown task zz" }] });
  const { pid } = await ask({ op: "health" }, e.TASKD_SOCKET);
  expect(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[3]).toBe(String(pid)); // its own session
  process.kill(pid);
});

const meta = (caps: object, version = "2026-07-28") => ({ _meta: {
  "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": caps } });
const tasks = meta({ extensions: { "io.modelcontextprotocol/tasks": {} } });

test("mcp modern: discovery, versions and results carry what the revision requires", async () => {
  const [d, list, bad, ping] = await mcp(rpc(1, "server/discover", meta({})) + rpc(2, "tools/list", meta({})) +
    rpc(3, "tools/list", meta({}, "1900-01-01")) + rpc(4, "ping", meta({})));
  expect(d.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"], cacheScope: "private",
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } });
  expect(list.result).toMatchObject({ resultType: "complete", cacheScope: "private" });
  expect(list.result.tools).toHaveLength(4);
  expect(bad.error).toMatchObject({ code: -32022, data: { supported: ["2026-07-28"], requested: "1900-01-01" } });
  expect(ping.result).toEqual({ resultType: "complete" });
});

test("mcp modern: task_run is a task only for a client that takes tasks", async () => {
  const [plain] = await mcp(rpc(1, "tools/call", { ...meta({}), name: "task_run", arguments: { cmd: "true" } }));
  expect(plain.result.resultType).toBe("complete");
  expect(JSON.parse(plain.result.content[0].text).wait_cmd).toContain(" wait ");
  const [t, status] = await mcp(rpc(1, "tools/call", { ...tasks, name: "task_run", arguments: { cmd: "sleep 0.4; echo bye; exit 5", label: "mt" } }) +
    rpc(2, "tools/call", { ...tasks, name: "task_status", arguments: {} }));
  expect(t.result).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 1000 });
  expect(new Date(t.result.createdAt).getTime()).toBeGreaterThan(Date.now() - 5000);
  expect(status.result.structuredContent.body.tasks.length).toBeGreaterThan(0);
  const get = async () => (await mcp(rpc(9, "tasks/get", { ...tasks, taskId: t.result.taskId })))[0].result; // a new shim each time
  expect(await get()).toMatchObject({ resultType: "complete", taskId: t.result.taskId, status: "working" });
  await wait(t.result.taskId);
  const end = await get();
  expect(end).toMatchObject({ status: "completed", createdAt: t.result.createdAt, result: { isError: true } });
  expect(end.result.content[0].text).toMatch(/^\[taskd\] mt FAILED rc=5 .* log=\S+-mt\.log \| last line: bye \| read the log file for the full output$/);
  const [good] = await mcp(rpc(1, "tools/call", { ...tasks, name: "task_run", arguments: { cmd: "echo a; echo b", label: "good" } }));
  await wait(good.result.taskId);
  const [fine] = await mcp(rpc(1, "tasks/get", { ...tasks, taskId: good.result.taskId }));
  expect(fine.result.result.isError).toBe(false);
  expect(fine.result.result.content[0].text).toEndWith("--- last 2 lines ---\na\nb");
});

test("mcp modern: a running task reports progress from its marker, then from similar past runs", async () => {
  const e = envFor("progress"); // its own history: other tests run like commands
  const at = e.TASKD_SOCKET;
  const message = async (cmd: string, label: string) => {
    const [t] = await mcp(rpc(1, "tools/call", { ...tasks, name: "task_run", arguments: { cmd, label } }), e);
    await Bun.sleep(300);
    const [got] = await mcp(rpc(1, "tasks/get", { ...tasks, taskId: t.result.taskId }), e);
    await ask({ op: "kill", task_id: t.result.taskId }, at);
    await ask({ op: "wait", task_id: t.result.taskId }, at);
    return got.result.statusMessage;
  };
  expect(await message("echo 'x PASSED [ 42%]'; sleep 30", "p-1 marked")).toMatch(/^p-1 marked ████░░░░░░ 42% \ds, log: \//);
  expect(await message("sleep 30", "p-2 build")).toMatch(/^p-2 build \ds, log: \//);
  for (const n of [3, 4, 5]) {
    const t = await ask({ op: "run", cmd: "sleep 1.2; exit 1", label: `p-${n} build` }, at);
    await ask({ op: "wait", task_id: t.task_id }, at);
  }
  expect(await message("sleep 30", "p-6 build")).toMatch(/^p-6 build [█░]{10} ~\d+% \ds, usually 1s, log: \//);
  const file = join(e.XDG_STATE_HOME, "taskd/history.jsonl");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const past = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(past.filter((r) => r.label.endsWith("build"))).toHaveLength(3); // killed ones are left out
  expect(past.at(-1)).toMatchObject({ label: "p-5 build", cmd: "sleep 1.2; exit 1", rc: 1 });
  process.kill((await ask({ op: "health" }, at)).pid);
});

test("mcp modern: cancelling a task kills it; an unknown one is an error", async () => {
  const [t] = await mcp(rpc(1, "tools/call", { ...tasks, name: "task_run", arguments: { cmd: "sleep 300" } }));
  const [ack, none] = await mcp(rpc(1, "tasks/cancel", { ...tasks, taskId: t.result.taskId }) + rpc(2, "tasks/get", { ...tasks, taskId: "zz" }));
  expect(ack.result).toEqual({ resultType: "complete" });
  expect(await wait(t.result.taskId)).toContain("FAILED rc=?");
  expect(none.error.code).toBe(-32602);
});

test("a failed pytest run is reported by its tests, through MCP and through taskd wait", async () => {
  const log = ["= test session starts =", "___ test_a ___", "t/a.py:3: in test_a", "E   assert 1 == 2",
    "= short test summary info =", "FAILED t/a.py::test_a", "= 1 failed, 2 passed in 0.10s ="].join("\\n");
  const start = async (cmd: string) => {
    const [t] = await mcp(rpc(1, "tools/call", { ...tasks, name: "task_run", arguments: { cmd, label: "red" } }));
    await wait(t.result.taskId);
    const [got] = await mcp(rpc(1, "tasks/get", { ...tasks, taskId: t.result.taskId }));
    return { id: t.result.taskId, status: got.result.status, ...got.result.result };
  };
  const red = await start(`printf '${log}\\n'; exit 1 # pytest`);
  expect([red.status, red.isError]).toEqual(["completed", false]);
  const text = red.content[0].text;
  expect(text).toMatch(/^\[taskd\] red FAILED rc=1 in 0s \(task \w+\) log=\S+\n1 failed, 2 passed in 0\.10s\n\nt\/a\.py::test_a\n  assert 1 == 2\n  at t\/a\.py:3$/);
  expect(await cli(["wait", red.id])).toMatchObject({ code: 0, out: `${text}\n` });
  const broken = await start("echo no docker; exit 1 # pytest");
  expect(broken.isError).toBe(true);
  expect(broken.content[0].text).toContain("| last line: no docker |");
  const script = await start(`printf '${log}\\nlint broke\\n'; exit 1`); // the command does not say it runs tests
  expect(script.isError).toBe(false);
  expect(script.content[0].text).toContain("t/a.py::test_a\n  assert 1 == 2\n");
  expect(script.content[0].text).toMatch(/\n\n--- last 5 lines ---\n(.*\n){4}lint broke$/);
  expect((await start(`printf '${log}\\n' # pytest`)).content[0].text).toContain("red ok rc=0");
});
