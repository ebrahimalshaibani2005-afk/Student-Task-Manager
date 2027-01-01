import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { rateLimit } from "express-rate-limit";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export function createApp(db) {
  const app = express();

  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json({ limit: "20kb" }));
  app.use(cookieParser());

  // Same-origin requests only for state-changing API endpoints.
  app.use("/api", (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    const host = req.get("host");
    if (origin && new URL(origin).host !== host) return res.status(403).json({ error: "Invalid origin" });
    next();
  });

  const authLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false });
  const emailSchema = z.email().max(254);
  const authSchema = z.object({ email: emailSchema, password: z.string().min(8).max(128) });
  const taskSchema = z.object({
    name: z.string().trim().min(1).max(150),
    date: z.iso.date(),
    subject: z.string().trim().min(1).max(80),
    repeat: z.enum(["none", "daily", "weekly"]),
    done: z.boolean().optional()
  });
  const subjectSchema = z.object({ name: z.string().trim().min(1).max(80) });

  function validate(schema, data, res) {
    const result = schema.safeParse(data);
    if (!result.success) {
      res.status(400).json({ error: "Invalid data", details: z.flattenError(result.error).fieldErrors });
      return null;
    }
    return result.data;
  }
  function publicUser(u) { return { id: u.id, email: u.email }; }
  function hashSession(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
  const isProduction = process.env.NODE_ENV === "production";
  const cookieOptions = { httpOnly: true, sameSite: "lax", secure: isProduction, path: "/" };
  async function createSession(store, res, id) {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await store.all("INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)", hashSession(token), id, expiresAt);
    res.cookie("tasker_sid", token, { ...cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000 });
  }
  async function requireAuth(req, res, next) {
    const token = req.cookies.tasker_sid;
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ error: "Please login" });
    const session = await db.get("SELECT users.id, users.email FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id_hash = ? AND sessions.expires_at > ?", hashSession(token), Date.now());
    if (!session) return res.status(401).json({ error: "Please login" });
    req.user = session;
    next();
  }
  function taskOutput(t) {
    return { id: t.id, name: t.name, date: t.date, subject: t.subject, subjectId: t.subject_id,
      repeat: t.repeat, done: !!t.done, nextCreated: !!t.next_created };
  }
  const getTask = (store, id, owner) => store.get("SELECT * FROM tasks WHERE id = ? AND user_id = ?", id, owner);
  function routeId(value) {
    const id = Number(value);
    return /^\d+$/.test(value) && Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
  }

  // Preserve the existing name-based API while resolving all new assignments
  // to the actual subject ID owned by the authenticated user.
  async function findSubjectId(store, userId, name) {
    if (name === "General") return null;
    return (await store.get("SELECT id FROM subjects WHERE user_id = ? AND name = ?", userId, name))?.id;
  }

  app.post("/api/auth/signup", authLimit, async (req, res) => {
    const values = validate(authSchema, req.body, res);
    if (!values) return;
    const email = values.email.trim().toLowerCase();
    const hash = await bcrypt.hash(values.password, 12);
    const user = await db.get("INSERT INTO users (email, password_hash) VALUES (?, ?) ON CONFLICT(email) DO NOTHING RETURNING id, email", email, hash);
    if (!user) return res.status(409).json({ error: "Account already exists" });
    await createSession(db, res, user.id);
    res.status(201).json({ user });
  });
  app.post("/api/auth/login", authLimit, async (req, res) => {
    const values = validate(authSchema, req.body, res);
    if (!values) return;
    const user = await db.get("SELECT id, email, password_hash FROM users WHERE email = ?", values.email.trim().toLowerCase());
    if (!user || !(await bcrypt.compare(values.password, user.password_hash))) return res.status(401).json({ error: "Wrong email or password" });
    await createSession(db, res, user.id);
    res.json({ user: publicUser(user) });
  });
  app.post("/api/auth/logout", async (req, res) => {
    const token = req.cookies.tasker_sid;
    if (token && /^[a-f0-9]{64}$/.test(token)) await db.all("DELETE FROM sessions WHERE id_hash = ?", hashSession(token));
    res.clearCookie("tasker_sid", cookieOptions);
    res.json({ ok: true });
  });
  app.get("/api/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  app.get("/api/subjects", requireAuth, async (req, res) => {
    res.json(await db.all("SELECT id, name FROM subjects WHERE user_id = ? ORDER BY name", req.user.id));
  });
  app.post("/api/subjects", requireAuth, async (req, res) => {
    const input = validate(subjectSchema, req.body, res);
    if (!input) return;
    const subject = await db.transaction(async tx => {
      await tx.lockOwner(req.user.id);
      return tx.get("INSERT INTO subjects (user_id, name) VALUES (?, ?) ON CONFLICT(user_id, name) DO NOTHING RETURNING id, name", req.user.id, input.name);
    });
    if (!subject) return res.status(409).json({ error: "Subject already exists" });
    res.status(201).json(subject);
  });
  app.delete("/api/subjects/:id", requireAuth, async (req, res) => {
    const id = routeId(req.params.id);
    if (!id) return res.status(404).json({ error: "Subject not found" });
    const result = await db.transaction(async tx => {
      await tx.lockOwner(req.user.id);
      return tx.get("DELETE FROM subjects WHERE id = ? AND user_id = ? RETURNING id", id, req.user.id);
    });
    if (!result) return res.status(404).json({ error: "Subject not found" });
    res.status(204).end();
  });

  app.get("/api/tasks", requireAuth, async (req, res) => {
    const params = [req.user.id];
    let sql = "SELECT * FROM tasks WHERE user_id = ?";
    if (typeof req.query.subject === "string" && req.query.subject) { sql += " AND subject = ?"; params.push(req.query.subject); }
    if (req.query.status === "completed") sql += " AND done = 1";
    if (req.query.status === "pending") sql += " AND done = 0";
    if (req.query.search) { sql += " AND LOWER(name) LIKE LOWER(?)"; params.push("%" + String(req.query.search).slice(0, 100) + "%"); }
    sql += " ORDER BY date ASC, id ASC";
    res.json((await db.all(sql, ...params)).map(taskOutput));
  });
  app.post("/api/tasks", requireAuth, async (req, res) => {
    const input = validate(taskSchema, req.body, res);
    if (!input) return;
    const result = await db.transaction(async tx => {
      await tx.lockOwner(req.user.id);
      const subjectId = await findSubjectId(tx, req.user.id, input.subject);
      if (subjectId === undefined) return null;
      return tx.get("INSERT INTO tasks (user_id, name, date, subject, subject_id, repeat, done) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
        req.user.id, input.name, input.date, input.subject, subjectId, input.repeat, Number(input.done ?? false));
    });
    if (!result) return res.status(400).json({ error: "Unknown subject" });
    res.status(201).json(taskOutput(result));
  });
  app.patch("/api/tasks/:id", requireAuth, async (req, res) => {
    const id = routeId(req.params.id);
    if (!id) return res.status(404).json({ error: "Task not found" });
    const result = await db.transaction(async tx => {
      await tx.lockOwner(req.user.id);
      const original = await getTask(tx, id, req.user.id);
      if (!original) return { status: 404, error: "Task not found" };
      const updates = taskSchema.partial().refine(v => Object.keys(v).length > 0).safeParse(req.body);
      if (!updates.success) return { status: 400, error: "Invalid data", details: z.flattenError(updates.error).fieldErrors };
      const changed = { ...taskOutput(original), ...updates.data };
      const subjectId = changed.subject === original.subject ? original.subject_id : await findSubjectId(tx, req.user.id, changed.subject);
      if (subjectId === undefined) return { status: 400, error: "Unknown subject" };
      await tx.all("UPDATE tasks SET name = ?, date = ?, subject = ?, subject_id = ?, repeat = ?, done = ? WHERE id = ? AND user_id = ?",
        changed.name, changed.date, changed.subject, subjectId, changed.repeat, Number(changed.done), original.id, req.user.id);
      if (changed.done && !original.done && changed.repeat !== "none" && !original.next_created) {
        const next = new Date(changed.date + "T12:00:00Z");
        next.setUTCDate(next.getUTCDate() + (changed.repeat === "daily" ? 1 : 7));
        const date = next.toISOString().slice(0, 10);
        await tx.all("INSERT INTO tasks (user_id, name, date, subject, subject_id, repeat) VALUES (?, ?, ?, ?, ?, ?)",
          req.user.id, changed.name, date, changed.subject, subjectId, changed.repeat);
        await tx.all("UPDATE tasks SET next_created = 1 WHERE id = ? AND user_id = ?", original.id, req.user.id);
      }
      return { task: taskOutput(await getTask(tx, original.id, req.user.id)) };
    });
    if (result.status) return res.status(result.status).json({ error: result.error, ...(result.details ? { details: result.details } : {}) });
    res.json(result.task);
  });
  app.delete("/api/tasks/:id", requireAuth, async (req, res) => {
    const id = routeId(req.params.id);
    if (!id) return res.status(404).json({ error: "Task not found" });
    const result = await db.transaction(async tx => {
      await tx.lockOwner(req.user.id);
      return tx.get("DELETE FROM tasks WHERE id = ? AND user_id = ? RETURNING id", id, req.user.id);
    });
    if (!result) return res.status(404).json({ error: "Task not found" });
    res.status(204).end();
  });

  app.get("/api/health", async (req, res) => {
    try { await db.get("SELECT 1 AS ok"); res.json({ ok: true }); }
    catch { res.status(503).json({ ok: false }); }
  });
  // Serve only public frontend files; NEVER expose server.js, database, or .env.
  app.get(["/", "/index.html"], (req, res) => res.sendFile(path.join(__dirname, "index.html")));
  app.get("/style.css", (req, res) => res.sendFile(path.join(__dirname, "style.css")));
  app.get("/script.js", (req, res) => res.sendFile(path.join(__dirname, "script.js")));
  app.use("/api", (req, res) => res.status(404).json({ error: "API route not found" }));
  app.use((err, req, res, next) => {
    console.error("Request failed", err.code || err.name);
    res.status(500).json({ error: "Server error" });
  });
  return app;
}
