import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, client, waitFor, password } from "../test-support/fixture.js";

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
