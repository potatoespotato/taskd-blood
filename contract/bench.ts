// bun contract/bench.ts NAME BIN PORT — prints one JSON object of measurements.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [name, bin, portS] = process.argv.slice(2);
const port = Number(portS);
const base = `http://127.0.0.1:${port}`;
const state = mkdtempSync(join(tmpdir(), "taskd-bench-"));
const env = { ...process.env, TASKD_PORT: portS, XDG_STATE_HOME: state };
const json = { "content-type": "application/json" };

const up = () => fetch(base + "/health").then((r) => r.ok, () => false);
async function start() {
  const t = performance.now();
  const p = Bun.spawn([bin], { env, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 5000 && !(await up()); i++) await Bun.sleep(0.2);
  return { p, ms: performance.now() - t };
}
const at = (a: number[], q: number) => a.toSorted((x, y) => x - y)[Math.floor(a.length * q)];

const starts: number[] = [];
for (let i = 0; i < 10; i++) {
  const s = await start();
  starts.push(s.ms);
  s.p.kill();
  await s.p.exited;
}
const { p } = await start();

function mem() {
  const r = readFileSync(`/proc/${p.pid}/smaps_rollup`, "utf8");
  const g = (k: string) => Number(r.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))![1]);
  return { rss_kb: g("Rss"), private_kb: g("Private_Dirty") + g("Private_Clean") };
}
// Nanoseconds on CPU, summed over live threads (finer than the 10 ms ticks of /proc/PID/stat).
const cpuNs = () =>
  readdirSync(`/proc/${p.pid}/task`).reduce(
    (sum, t) => sum + Number(readFileSync(`/proc/${p.pid}/task/${t}/schedstat`, "utf8").split(" ")[0]), 0);
async function cpuShare(ms: number) {
  const c = cpuNs();
  await Bun.sleep(ms);
  return (cpuNs() - c) / 1e6 / ms * 100;
}
const run = async (cmd: string) =>
  (await fetch(base + "/run", { method: "POST", headers: json, body: JSON.stringify({ cmd, cwd: "/" }) })).json() as any;
const sub = (id: string) =>
  new Promise<{ at: number; frame: string }>((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events?task_id=${id}`);
    ws.onmessage = (e) => res({ at: performance.timeOrigin + performance.now(), frame: String(e.data) });
    ws.onerror = rej;
  });

const out: any = { name, start_ms: at(starts, 0.5), threads: readdirSync(`/proc/${p.pid}/task`).length, idle: mem() };
out.cpu_percent_idle = await cpuShare(4000);
const long = await run("sleep 100");
void sub(long.task_id).catch(() => {});
await Bun.sleep(100);
out.cpu_percent_one_running_task = await cpuShare(4000);

const lat: number[] = [];
for (let i = 0; i < 40; i++) {
  const t = await run("sleep 0.05; date +%s%N");
  const r = await sub(t.task_id);
  lat.push(r.at - Number(r.frame.split("\n").at(-1)) / 1e6);
}
out.exit_to_frame_ms = { median: at(lat, 0.5), p95: at(lat, 0.95) };

const c = cpuNs();
let n = 0;
const end = performance.now() + 4000;
await Promise.all(Array.from({ length: 16 }, async () => {
  while (performance.now() < end) {
    await (await fetch(base + "/health")).arrayBuffer();
    n++;
  }
}));
out.health_rps_client_limited = Math.round(n / 4);
out.health_cpu_us_per_request = (cpuNs() - c) / 1000 / n;

const many = await run("sleep 3; echo x");
const subs = Array.from({ length: 200 }, () => sub(many.task_id));
await Bun.sleep(1500);
out.with_200_subscribers = mem();
await Promise.all(subs);
for (let k = 0; k < 10; k++) await Promise.all(Array.from({ length: 50 }, () => run("true")));
await Bun.sleep(700);
out.after_500_tasks = mem();
out.health_after = await (await fetch(base + "/health")).json();
out.fds_after = readdirSync(`/proc/${p.pid}/fd`).length;

await fetch(base + "/kill", { method: "POST", headers: json, body: JSON.stringify({ task_id: long.task_id }) });
await Bun.sleep(200);
p.kill();
await p.exited;
rmSync(state, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));
process.exit(0);
