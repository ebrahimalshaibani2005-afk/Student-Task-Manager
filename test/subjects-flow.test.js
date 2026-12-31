import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, client, waitFor } from "../test-support/fixture.js";

const json = (body, method = "POST") => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
});
const options = select => [...select.options].map(option => option.value);

test("duplicate subjects return 409, preserve one record and show feedback in the UI", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("duplicate-subject@example.test");
  c.$("subjectName").value = "Database Systems";
  c.$("subjectForm").requestSubmit();
  await waitFor(() => c.$("subjectList").textContent.includes("Database Systems"));
  const duplicate = await c.request("/api/subjects", json({ name: "  Database Systems  " }));
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "Subject already exists" });
  assert.equal((await (await c.request("/api/subjects")).json()).length, 1);

  c.$("subjectName").value = "Database Systems";
  c.$("subjectForm").requestSubmit();
  await waitFor(() => c.alerts.includes("Subject already exists"));

  await c.logout();
  await c.signup("another-subject-owner@example.test");
  assert.equal((await c.request("/api/subjects", json({ name: "Database Systems" }))).status, 201);
});

test("deleted subjects can remain on existing tasks and recurring copies, but cannot be used for new tasks", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("historical-subject@example.test");
  const subject = await (await c.request("/api/subjects", json({ name: "Algorithms" }))).json();
  const task = await (await c.request("/api/tasks", json({
    name: "Practice", date: "2027-01-05", subject: subject.name, repeat: "daily"
  }))).json();
  assert.equal((await c.request("/api/subjects/" + subject.id, { method: "DELETE" })).status, 204);
  const completed = await c.request("/api/tasks/" + task.id, json({ done: true }, "PATCH"));
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).subject, subject.name);
  let tasks = await (await c.request("/api/tasks")).json();
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].date, "2027-01-06");
  assert.equal(tasks[1].subject, subject.name);
  assert.equal((await c.request("/api/tasks/" + tasks[1].id, json({ name: "Revised practice", subject: subject.name }, "PATCH"))).status, 200);
  assert.equal((await c.request("/api/tasks", json({ name: "New task", date: "2027-01-07", subject: subject.name, repeat: "none" }))).status, 400);

  const other = await (await c.request("/api/tasks", json({ name: "General task", date: "2027-01-07", subject: "General", repeat: "none" }))).json();
  assert.equal((await c.request("/api/tasks/" + other.id, json({ subject: subject.name }, "PATCH"))).status, 400);
  assert.equal((await c.request("/api/tasks/" + tasks[1].id, json({ subject: "General" }, "PATCH"))).status, 200);
});

test("UI keeps deleted subject labels filterable and editable without offering them to new tasks", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("historical-ui@example.test");
  c.$("subjectName").value = "Econometrics";
  c.$("subjectForm").requestSubmit();
  await waitFor(() => options(c.$("taskSubject")).includes("Econometrics"));
  c.$("taskName").value = "Study regression";
  c.$("taskDate").value = "2027-01-15";
  c.$("taskSubject").value = "Econometrics";
  c.$("taskFormElement").requestSubmit();
  await waitFor(() => c.$("taskList").textContent.includes("Study regression"));

  c.$("subjectList").querySelector("button").click();
  await waitFor(() => !c.$("subjectList").textContent.includes("Econometrics"));
  assert.ok(c.$("taskList").textContent.includes("Econometrics"));
  assert.ok(options(c.$("subjectFilter")).includes("Econometrics"));
  assert.ok(!options(c.$("taskSubject")).includes("Econometrics"));
  c.$("subjectFilter").value = "Econometrics";
  const Event = c.$("subjectFilter").ownerDocument.defaultView.Event;
  c.$("subjectFilter").dispatchEvent(new Event("input"));
  assert.ok(c.$("taskList").textContent.includes("Study regression"));

  c.$("taskList").querySelector("button").click();
  assert.equal(c.$("taskSubject").value, "Econometrics");
  c.$("taskName").value = "Study linear regression";
  c.$("taskFormElement").requestSubmit();
  await waitFor(() => c.$("taskList").textContent.includes("Study linear regression"));
  assert.ok(!options(c.$("taskSubject")).includes("Econometrics"));
  c.$("taskList").querySelector("input").click();
  await waitFor(() => c.$("completed").textContent === "1");
  const [stored] = await (await c.request("/api/tasks")).json();
  assert.equal(stored.subject, "Econometrics");
  assert.equal(stored.done, true);
  assert.deepEqual(c.alerts, []);
});

test("editing stays on the same task when a recurring task changes the list order", async t => {
  const { base } = await fixture(t);
  const c = await client(t, base);
  await c.signup("stable-edit@example.test");
  async function add(name, date, repeat) {
    c.$("taskName").value = name;
    c.$("taskDate").value = date;
    c.$("taskRepeat").value = repeat;
    c.$("taskFormElement").requestSubmit();
    await waitFor(() => c.$("taskList").textContent.includes(name));
  }
  await add("Earlier daily task", "2027-01-01", "daily");
  await add("Target task", "2027-01-10", "none");
  const original = (await (await c.request("/api/tasks")).json()).find(x => x.name === "Target task");
  const rows = [...c.$("taskList").querySelectorAll(".task")];
  rows.find(row => row.textContent.includes("Target task")).querySelector("button").click();
  rows.find(row => row.textContent.includes("Earlier daily task")).querySelector("input").click();
  await waitFor(() => c.$("total").textContent === "3");
  c.$("taskName").value = "Revised target task";
  c.$("taskFormElement").requestSubmit();
  await waitFor(() => c.$("taskList").textContent.includes("Revised target task"));
  const tasks = await (await c.request("/api/tasks")).json();
  assert.equal(tasks.find(x => x.id === original.id).name, "Revised target task");
  assert.equal(tasks.filter(x => x.name === "Earlier daily task").length, 2);
  assert.deepEqual(c.alerts, []);
});
