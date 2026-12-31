import assert from "node:assert/strict";
import { test } from "node:test";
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
const password = "TestPass123!";

async function waitFor(predicate, message = "condition was not met") {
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

async function fixture(t) {
  const data = await mkdtemp(join(tmpdir(), "tasker-auth-test-"));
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
      env: { ...process.env, NODE_ENV: "test", DATA_DIR: data, PORT: String(port) },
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
  await start();
  return { base, restart: async () => { await stop(); await start(); } };
}

async function client(t, base) {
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

test("signup then logout returns to login and the same account works", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("first@example.test");
  await c.logout();
  assert.equal(c.$("authButton").textContent, "Login");
  assert.equal(c.$("authTitle").textContent, "Welcome back!");
  assert.equal(c.$("email").value, "");
  assert.equal(c.$("password").value, "");
  assert.equal((await c.request("/api/me")).status, 401);
  await c.login("first@example.test");
  assert.ok(c.requests.some(r => r.url === "/api/auth/login" && r.status === 200));
  assert.equal(c.$("welcomeName").textContent, "first");
});

test("password confirmation is required only on signup and mismatches make no request", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  assert.equal(c.$("confirmBox").hidden, true);
  assert.equal(c.$("confirmPassword").disabled, true);
  c.toggle();
  assert.equal(c.$("confirmBox").hidden, false);
  assert.equal(c.$("confirmPassword").required, true);
  c.submit("confirm@example.test", password, "Different123!");
  assert.match(c.$("authError").textContent, /do not match/i);
  assert.ok(!c.requests.some(r => r.url === "/api/auth/signup"));
  c.toggle();
  assert.equal(c.$("confirmBox").hidden, true);
  assert.equal(c.$("confirmPassword").disabled, true);
  assert.equal(c.$("password").value, "");
  c.toggle();
  c.submit("confirm@example.test", password);
  await waitFor(() => !c.$("app").hidden);
  assert.ok(c.requests.some(r => r.url === "/api/auth/signup" && r.status === 201));
});

test("duplicate registration and wrong password are rejected; normalized email logs in", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("Mixed@Example.test");
  await c.logout();
  c.toggle();
  c.submit("mixed@example.test", password);
  await waitFor(() => c.$("authError").textContent === "Account already exists");
  assert.ok(c.requests.some(r => r.url === "/api/auth/signup" && r.status === 409));
  c.toggle();
  c.submit("mixed@example.test", "WrongPass123");
  await waitFor(() => c.$("authError").textContent === "Wrong email or password");
  assert.equal(c.$("app").hidden, true);
  c.submit("MIXED@example.test", password);
  await waitFor(() => !c.$("app").hidden);
  assert.equal(c.$("welcomeName").textContent, "mixed");
});

test("existing tasks and subjects survive logout, and new accounts get a clean workspace", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("owner@example.test");
  c.$("subjectName").value = "Data science";
  c.$("subjectForm").requestSubmit();
  await waitFor(() => c.$("subjectList").textContent.includes("Data science"));
  c.$("taskName").value = "Private task";
  c.$("taskDate").value = "2027-01-15";
  c.$("taskSubject").value = "Data science";
  c.$("taskFormElement").requestSubmit();
  await waitFor(() => c.$("taskList").textContent.includes("Private task"));
  const [privateTask] = await (await c.request("/api/tasks")).json();
  c.$("taskList").querySelector("button").click();
  c.$("search").value = "private";
  c.$("filter").value = "pending";
  c.$("subjectFilter").value = "Data science";
  await c.logout();
  assert.equal(c.$("taskName").value, "");
  assert.equal(c.$("saveTaskBtn").textContent, "+ Add Task");
  assert.equal(c.$("search").value, "");
  assert.equal(c.$("filter").value, "all");
  assert.equal(c.$("dayTasks").textContent, "");
  assert.ok(!c.$("taskList").textContent.includes("Private task"));
  await c.signup("other@example.test");
  assert.deepEqual(await (await c.request("/api/tasks")).json(), []);
  assert.deepEqual(await (await c.request("/api/subjects")).json(), []);
  const forbidden = await c.request("/api/tasks/" + privateTask.id, { method: "DELETE" });
  assert.equal(forbidden.status, 404);
  await c.logout();
  await c.login("owner@example.test");
  await waitFor(() => c.$("taskList").textContent.includes("Private task"));
  assert.match(c.$("subjectList").textContent, /Data science/);
  assert.deepEqual(c.alerts, []);
});

test("account, tasks and subjects survive a server restart with the same data directory", async t => {
  const f = await fixture(t);
  const c = await client(t, f.base);
  await c.signup("persist@example.test");
  const json = body => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await c.request("/api/subjects", json({ name: "Persistence" }))).status, 201);
  assert.equal((await c.request("/api/tasks", json({ name: "Saved task", date: "2027-02-01", subject: "Persistence", repeat: "none" }))).status, 201);
  await c.logout();
  await f.restart();
  await c.login("persist@example.test");
  await waitFor(() => c.$("taskList").textContent.includes("Saved task"));
  assert.match(c.$("subjectList").textContent, /Persistence/);
});
