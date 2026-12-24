// Black-box contract of taskd. Run: TASKD_BIN=/path/to/taskd bun test contract
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.TASKD_BIN!;
const port = Number(process.env.TASKD_TEST_PORT ?? 18787);
const base = `http://127.0.0.1:${port}`;
const state = mkdtempSync(join(tmpdir(), "taskd-contract-"));
let daemon: ReturnType<typeof Bun.spawn>;

const post = (path: string, body: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const run = async (body: object) => (await post("/run", body)).json() as Promise<any>;

function events(id: string): Promise<{ frames: string[]; code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events?task_id=${id}`);
    const frames: string[] = [];
    ws.onmessage = (e) => frames.push(String(e.data));
    ws.onclose = (e) => resolve({ frames, code: e.code, reason: e.reason });
    ws.onerror = () => reject(new Error("ws error"));
  });
}

beforeAll(async () => {
  daemon = Bun.spawn([bin], {
    env: { ...process.env, TASKD_PORT: String(port), XDG_STATE_HOME: state },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let i = 0; i < 100; i++) {
    if (daemon.exitCode !== null) throw new Error("daemon exited");
    if (await fetch(base + "/health").then((r) => r.ok, () => false)) return;
    await Bun.sleep(20);
  }
  throw new Error("daemon did not start");
});
afterAll(async () => {
  daemon.kill();
  await daemon.exited;
  rmSync(state, { recursive: true, force: true });
});

test("run answers with a running summary", async () => {
  const t = await run({ cmd: "sleep 0.1", cwd: "/tmp", label: "a/b" });
  expect(Object.keys(t)).toEqual([
    "task_id", "label", "status", "rc", "pid", "cmd", "cwd", "duration_s", "log_path",
  ]);
  expect(t).toMatchObject({ label: "a/b", status: "running", rc: null, cmd: "sleep 0.1", cwd: "/tmp", duration_s: 0 });
  expect(t.task_id).toMatch(/^[0-9a-f]{8}$/);
  expect(t.pid).toBeGreaterThan(0);
  expect(t.log_path).toBe(`${state}/taskd/logs/${t.task_id}-a_b.log`);
  await events(t.task_id);
});

test("defaults: label is the first word, cwd is HOME", async () => {
  const t = await run({ cmd: "true --x" });
  expect(t.label).toBe("true");
  expect(t.cwd).toBe(process.env.HOME);
});

test("live subscriber gets one frame, then a normal close", async () => {
  const t = await run({ cmd: "sleep 0.3; echo out; echo err >&2; exit 7", label: "x", notify_tail: 1 });
  const { frames, code, reason } = await events(t.task_id);
  expect(frames).toEqual([
    `[taskd] x FAILED rc=7 in 0s (task ${t.task_id}) log=${t.log_path}\n--- last 1 lines ---\nerr`,
  ]);
  expect([code, reason]).toEqual([1000, "task finished"]);
});

test("every subscriber gets the frame", async () => {
  const t = await run({ cmd: "sleep 0.3; echo hi", label: "many" });
  const got = await Promise.all(Array.from({ length: 5 }, () => events(t.task_id)));
  for (const g of got) expect(g.frames[0]).toContain("many ok rc=0");
});

test("late subscriber is replayed the frame; status and logs agree", async () => {
  const t = await run({ cmd: "printf 'a\\nb\\nc'", session_id: "s1" });
  await events(t.task_id);
  const again = await events(t.task_id);
  expect(again.frames[0]).toEndWith("--- last 3 lines ---\na\nb\nc");
  const s: any = await (await fetch(`${base}/status?task_id=${t.task_id}`)).json();
  expect(s).toMatchObject({ status: "exited", rc: 0, pid: t.pid });
  const l: any = await (await fetch(`${base}/logs?task_id=${t.task_id}&tail=2`)).json();
  expect(l).toEqual({ ...s, lines: ["b", "c"] });
});

test("status filters by session, * means all", async () => {
  await run({ cmd: "true", session_id: "s2" });
  const count = async (q: string) =>
    ((await (await fetch(`${base}/status${q}`)).json()) as any).tasks.length;
  expect(await count("?session_id=s2")).toBe(1);
  expect(await count("?session_id=nobody")).toBe(0);
  expect(await count("?session_id=*")).toBe(await count(""));
  expect(await count("")).toBeGreaterThan(1);
});

test("kill takes the whole group down, rc becomes null", async () => {
  const t = await run({ cmd: "sleep 300 & echo $!; wait", label: "k" });
  await Bun.sleep(200);
  const l: any = await (await fetch(`${base}/logs?task_id=${t.task_id}`)).json();
  const grandchild = Number(l.lines[0]);
  const done = events(t.task_id);
  expect((await post("/kill", { task_id: t.task_id })).status).toBe(200);
  expect((await done).frames[0]).toContain("k FAILED rc=?");
  await Bun.sleep(100);
  expect(() => process.kill(grandchild, 0)).toThrow();
  const s: any = await (await fetch(`${base}/status?task_id=${t.task_id}`)).json();
  expect(s.rc).toBeNull();
});

test("errors", async () => {
  for (const r of [
    await fetch(`${base}/status?task_id=nope`),
    await fetch(`${base}/logs?task_id=nope`),
    await post("/kill", { task_id: "nope" }),
  ]) {
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "unknown task nope" });
  }
  await expect(events("nope")).rejects.toThrow();
  const bad = await post("/run", { cmd: "true", cwd: "/does/not/exist" });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).error).toStartWith("spawn failed: ");
});

test("bodies not declared as JSON are refused, so a web page cannot run commands", async () => {
  const before = ((await (await fetch(base + "/health")).json()) as any).tasks;
  for (const path of ["/run", "/kill"]) {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "text/plain; x=application/json"]) {
      const r = await fetch(base + path, {
        method: "POST", headers: { "content-type": type }, body: '{"cmd":"true","task_id":"x"}',
      });
      expect(r.status).toBe(415);
    }
  }
  expect(((await (await fetch(base + "/health")).json()) as any).tasks).toBe(before);
  const ok = await fetch(base + "/run", {
    method: "POST", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: '{"cmd":"true"}',
  });
  expect(ok.status).toBe(200);
});

test("a subscriber that leaves is forgotten while the task still runs", async () => {
  const t = await run({ cmd: "sleep 1" });
  const count = async () => ((await (await fetch(base + "/health")).json()) as any).subscribers;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/events?task_id=${t.task_id}`);
  await new Promise((r) => (ws.onopen = r));
  await Bun.sleep(100);
  expect(await count()).toBe(1);
  ws.close();
  await Bun.sleep(100);
  expect(await count()).toBe(0);
  await events(t.task_id);
});

test("big log:only the tail is returned", async () => {
  const t = await run({ cmd: "seq 1 200000", label: "big" });
  await events(t.task_id);
  const l: any = await (await fetch(`${base}/logs?task_id=${t.task_id}&tail=3`)).json();
  expect(l.lines).toEqual(["199998", "199999", "200000"]);
});

test("health counts", async () => {
  const h: any = await (await fetch(base + "/health")).json();
  expect(Object.keys(h).sort()).toEqual(["ok", "pid", "running", "subscribers", "tasks"]);
  expect(h).toMatchObject({ ok: true, pid: daemon.pid, running: 0 });
});
