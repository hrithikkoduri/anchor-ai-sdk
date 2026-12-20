// Live check of the stathmos provider against a running stathmosd (STATHMOS_URL, default
// http://127.0.0.1:7070). Creates real machines and deletes them at the end.
import { stathmos } from "../src/sandbox/stathmos/index.js";

const url = process.env.STATHMOS_URL ?? "http://127.0.0.1:7070";
const provider = stathmos({ url, token: process.env.STATHMOS_TOKEN, diskMib: 4096 });
const t0 = Date.now();
const lap = (label: string) => console.log(`${label}: ${Date.now() - t0} ms`);

const health = await provider.probe();
console.log("probe:", health.ok, health.detail);

const sandbox = provider.create({ repoUrl: "https://github.com/octocat/Hello-World", retain: true });
await sandbox.start();
lap(`started ${sandbox.id} (machine + git + clone)`);
const ls = await sandbox.exec("git log --oneline -1 && ls");
console.log(" ", ls.exitCode, ls.stdout.trim().replace(/\n/g, " | "));

const proc = await sandbox.openProcess!("cat", []);
await proc.write("hello through stdin\n");
await proc.endInput();
let echoed = "";
for await (const chunk of proc.stdout) echoed += Buffer.from(chunk).toString();
const exit = await proc.wait();
console.log("  process:", JSON.stringify(echoed.trim()), "exit", exit.exitCode);

const sleeper = await sandbox.openProcess!("sleep", ["300"]);
await sleeper.kill("SIGTERM");
console.log("  killed process exit:", (await sleeper.wait()).exitCode);

await sandbox.exec("echo 'stathmos was here' > notes.txt");
const cp = await sandbox.checkpoint("add notes");
console.log("  checkpoint:", cp.sha.slice(0, 8), cp.message);

const bg = await sandbox.exec("sleep 3; echo done-in-background", { backgroundAfterSecs: 1 });
console.log("  background:", bg.background?.jobId ? "detached" : "ran inline");
await new Promise((r) => setTimeout(r, 4000));
const polled = await sandbox.pollJob!(bg.background!.jobId);
console.log("  polled:", polled?.exitCode, polled?.stdout.trim());

await sandbox.destroy(); // retained → paused to disk
lap("retained (paused)");

const again = provider.adopt({ id: sandbox.id, backend: "stathmos" });
await again.start();
lap("adopted (woke the same machine)");
const kept = await again.exec("git log --oneline -1 && cat notes.txt");
console.log(" ", kept.stdout.trim().replace(/\n/g, " | "));

await provider.release({ id: sandbox.id, backend: "stathmos" });
lap("released (deleted)");
let gone = false;
try {
  await provider.adopt({ id: sandbox.id, backend: "stathmos" }).start();
} catch (err) {
  gone = provider.isGone?.(err) ?? false;
}
console.log("  adopt after release is gone:", gone);
console.log(gone && kept.exitCode === 0 && exit.exitCode === 0 && polled?.exitCode === 0 ? "PASS" : "FAIL");
