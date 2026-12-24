// bun contract/bench-socket.ts BIN [RUST_MCP_BIN] — prints one JSON object of measurements.
// The socket counterpart of bench.ts (which measures the HTTP daemon).
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [bin, rustMcp] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "taskd-bench-"));
const socket = join(dir, "t.sock");
const env = { ...process.env, TASKD_SOCKET: socket, XDG_STATE_HOME: dir, TASKD_PORT: "18795" };

function ask(req: object): Promise<any> {
  return new Promise((resolve, reject) => {
    let got = "";
    const s = connect(socket, () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => (got += d)).on("end", () => resolve(JSON.parse(got))).on("error", reject);
  });
}
const up = () => ask({ op: "health" }).then(() => true, () => false);
async function start() {
  const t = performance.now();
  const p = Bun.spawn([bin], { env, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 5000 && !(await up()); i++) await Bun.sleep(0.2);
  return { p, ms: performance.now() - t };
}
const at = (a: number[], q: number) => a.toSorted((x, y) => x - y)[Math.floor(a.length * q)];
const now = () => performance.timeOrigin + performance.now();
function mem(pid: number) {
  const r = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const g = (k: string) => Number(r.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))![1]);
  return { rss_kb: g("Rss"), private_kb: g("Private_Dirty") + g("Private_Clean") };
}

const starts: number[] = [];
for (let i = 0; i < 10; i++) {
  const s = await start();
  starts.push(s.ms);
  s.p.kill();
  await s.p.exited;
}
const { p } = await start();
const cpuNs = () =>
  readdirSync(`/proc/${p.pid}/task`).reduce(
    (sum, t) => sum + Number(readFileSync(`/proc/${p.pid}/task/${t}/schedstat`, "utf8").split(" ")[0]), 0);
async function cpuShare(ms: number) {
  const c = cpuNs();
  await Bun.sleep(ms);
  return (cpuNs() - c) / 1e6 / ms * 100;
}
const run = (cmd: string) => ask({ op: "run", cmd, cwd: "/" });
const stamp = (frame: string) => Number(frame.trimEnd().split("\n").at(-1)) / 1e6;

const out: any = { start_ms: at(starts, 0.5), threads: readdirSync(`/proc/${p.pid}/task`).length, idle: mem(p.pid) };
out.cpu_percent_idle = await cpuShare(4000);
const long = await run("sleep 100");
const waiter = Bun.spawn([bin, "wait", long.task_id], { env, stdout: "ignore" });
await Bun.sleep(100);
out.wait_process = mem(waiter.pid);
out.cpu_percent_one_running_task = await cpuShare(4000);

const viaSocket: number[] = [], viaCli: number[] = [];
for (let i = 0; i < 40; i++) {
  const t = await run("sleep 0.05; date +%s%N");
  const cli = Bun.spawn([bin, "wait", t.task_id], { env, stdout: "pipe" });
  const printed = cli.stdout.getReader().read().then((r) => ({ at: now(), text: new TextDecoder().decode(r.value) }));
  const r = await ask({ op: "wait", task_id: t.task_id });
  viaSocket.push(now() - stamp(r.frame));
  const c = await printed;
  viaCli.push(c.at - stamp(c.text));
}
out.exit_to_frame_ms = { median: at(viaSocket, 0.5), p95: at(viaSocket, 0.95) };
out.exit_to_wait_output_ms = { median: at(viaCli, 0.5), p95: at(viaCli, 0.95) };

const c = cpuNs();
let n = 0;
const end = performance.now() + 4000;
await Promise.all(Array.from({ length: 16 }, async () => {
  while (performance.now() < end) {
    await ask({ op: "health" });
    n++;
  }
}));
out.health_cpu_us_per_connection = (cpuNs() - c) / 1000 / n;

const many = await run("sleep 3; echo x");
const waits = Array.from({ length: 200 }, () => ask({ op: "wait", task_id: many.task_id }));
await Bun.sleep(1500);
out.with_200_waiters = mem(p.pid);
await Promise.all(waits);
for (let k = 0; k < 10; k++) await Promise.all(Array.from({ length: 50 }, () => run("true")));
await Bun.sleep(700);
out.after_500_tasks = mem(p.pid);
out.health_after = await ask({ op: "health" });
out.fds_after = readdirSync(`/proc/${p.pid}/fd`).length;

// The MCP shims, right after the handshake: neither starts a daemon for it.
async function shim(cmd: string[]) {
  const s = Bun.spawn(cmd, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  s.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"b","version":"1"}}}\n' +
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  s.stdin.flush();
  await s.stdout.getReader().read();
  await Bun.sleep(200);
  const m = mem(s.pid);
  s.kill();
  await s.exited;
  return m;
}
out.mcp_shim = await shim([bin, "mcp"]);
if (rustMcp) out.rust_mcp_shim = await shim([rustMcp]);

await ask({ op: "kill", task_id: long.task_id });
await waiter.exited;
p.kill();
await p.exited;
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));
process.exit(0);
