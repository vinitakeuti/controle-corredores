import { cp, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { prepareBillingReminderScheduler } from "./billing-reminder-scheduler.mjs";

await mkdir(".next/standalone/.next", { recursive: true });
await cp(".next/static", ".next/standalone/.next/static", { recursive: true, force: true });
await cp("public", ".next/standalone/public", { recursive: true, force: true });

const startBillingReminders = prepareBillingReminderScheduler(process.env);

const server = spawn(process.execPath, ["server.js"], {
  cwd: ".next/standalone",
  env: process.env,
  stdio: "inherit",
});
startBillingReminders(process.env.PORT || "3000");

server.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
