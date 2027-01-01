import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const root = new URL("../", import.meta.url);
const html = await readFile(new URL("index.html", root), "utf8");
const script = await readFile(new URL("script.js", root), "utf8");
export const password = "TestPass123!";

export async function waitFor(predicate, message = "condition was not met") {
  const end = Date.now() + 8000;
  while (!predicate() && Date.now() < end) await delay(20);
  assert.ok(predicate(), message);
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function fixture(t, initialize) {
  const data = await mkdtemp(join(tmpdir(), "tasker-test-"));
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  async function start() {
    child = spawn(process.execPath, ["server.js"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: "", DATA_DIR: data, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let logs = "";
    child.stdout.on("data", chunk => { logs += chunk; });
    child.stderr.on("data", chunk => { logs += chunk; });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Server exited: " + logs);
      try {
        if ((await fetch(base + "/api/health")).ok) return;
      } catch {}
      await delay(30);
    }
    throw new Error("Server did not start: " + logs);
  }
  t.after(async () => { await stop(); await rm(data, { recursive: true, force: true }); });
  if (initialize) await initialize(data);
  await start();
  return { base, dataDir: data, restart: async () => { await stop(); await start(); } };
}

export async function client(t, base) {
  const dom = new JSDOM(html, { url: base, runScripts: "outside-only" });
  const w = dom.window;
  const $ = id => w.document.getElementById(id);
  const requests = [];
  const alerts = [];
  let cookie = "";
  w.alert = value => alerts.push(value);
  w.confirm = () => true;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.fetch = async (url, options = {}) => {
    const headers = { ...options.headers };
    if (cookie) headers.Cookie = cookie;
    if (options.method && options.method !== "GET") headers.Origin = base;
    const response = await fetch(new URL(url, base), { ...options, headers });
    requests.push({ url, status: response.status });
    const set = response.headers.get("set-cookie");
    if (set?.startsWith("tasker_sid=")) {
      cookie = set.split(";")[0];
      if (cookie === "tasker_sid=") cookie = "";
    }
    return response;
  };
  t.after(() => w.close());
  w.eval(script);
  await waitFor(() => requests.some(r => r.url === "/api/me") && !$("authButton").disabled);
  await delay(30);
  function toggle() { $("switchAuth").click(); }
  function submit(email, pass, confirmation = pass) {
    $("email").value = email;
    $("password").value = pass;
    const confirm = $("confirmPassword");
    if (confirm && !confirm.disabled) confirm.value = confirmation;
    $("authForm").requestSubmit();
  }
  async function signup(email) {
    toggle();
    submit(email, password);
    await waitFor(() => !$("app").hidden, "signup did not open the dashboard");
    await waitFor(() => requests.some(r => r.url === "/api/tasks" && r.status === 200) && !$("authButton").disabled);
    await delay(20);
  }
  async function logout() {
    $("logoutBtn").click();
    await waitFor(() => !$("authPage").hidden && $("app").hidden, "logout did not return to auth");
  }
  async function login(email) {
    submit(email, password);
    await waitFor(() => !$("app").hidden, "login did not open the dashboard");
  }
  return { $, requests, alerts, toggle, submit, signup, logout, login, request: w.fetch };
}
