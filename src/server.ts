import express from "express";
import rateLimit from "express-rate-limit";
import morgan from "morgan";
import Database from "better-sqlite3";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { z } from "zod";

// ---------- Config ----------
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const HASH_SALT = process.env.HASH_SALT || "local-dev-salt";
const CODE_LEN = 7;

// ---------- DB path setup ----------
// Use /tmp on Render Free tier (ephemeral) or local data.db when testing locally
const DB_PATH = process.env.DB_PATH || (process.env.RENDER ? "/tmp/data.db" : path.join(process.cwd(), "data.db"));

try {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
} catch (err: any) {
  console.warn("⚠️  Could not create DB directory:", err.message);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");

// ---------- Types ----------
interface LinkRow {
  code: string;
  targetUrl: string;
  createdAt: number;
  expireAt?: number;
  isCustom: number;
  clicks: number;
  lastClickAt?: number;
}

// ---------- Schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS links (
  code        TEXT PRIMARY KEY,
  targetUrl   TEXT NOT NULL,
  createdAt   INTEGER NOT NULL,
  expireAt    INTEGER,
  isCustom    INTEGER NOT NULL DEFAULT 0,
  clicks      INTEGER NOT NULL DEFAULT 0,
  lastClickAt INTEGER
);
CREATE INDEX IF NOT EXISTS idx_links_expireAt ON links(expireAt);

CREATE TABLE IF NOT EXISTS clicks_daily (
  id    TEXT PRIMARY KEY,
  code  TEXT NOT NULL,
  day   TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  lastClickAt INTEGER,
  FOREIGN KEY(code) REFERENCES links(code) ON DELETE CASCADE
);
`);

// ---------- Helpers ----------
const base62Alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
function toBase62(buf: Buffer): string {
  let n = BigInt("0x" + buf.subarray(0, 8).toString("hex"));
  let out = "";
  do {
    const r = Number(n % 62n);
    out = base62Alphabet[r] + out;
    n = n / 62n;
  } while (n > 0n);
  return out;
}

function makeCode(url: string, attempt = 0) {
  const h = crypto.createHash("sha256").update(HASH_SALT + "|" + attempt + "|" + url).digest();
  return toBase62(h).slice(0, CODE_LEN);
}

function nowMs() { return Date.now(); }
function ymd(ts: number) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// ---------- Validation ----------
const urlSchema = z.object({
  url: z.string().url("Invalid URL").refine((u) => /^https?:/.test(u), "Only http/https allowed"),
  custom: z.string().regex(/^[0-9a-zA-Z_-]{3,32}$/).optional(),
  expireAt: z.number().int().positive().optional()
});

// ---------- SQL Statements ----------
const stmtGetLink = db.prepare("SELECT * FROM links WHERE code = ?");
const stmtFindByTarget = db.prepare("SELECT * FROM links WHERE targetUrl = ? AND (expireAt IS NULL OR expireAt > ?)");
const stmtInsertLink = db.prepare(`
  INSERT INTO links (code, targetUrl, createdAt, expireAt, isCustom)
  VALUES (@code, @targetUrl, @createdAt, @expireAt, @isCustom)
`);
const stmtUpdateClicks = db.prepare(`
  UPDATE links SET clicks = clicks + 1, lastClickAt = @ts WHERE code = @code
`);
const stmtUpsertDaily = db.prepare(`
  INSERT INTO clicks_daily (id, code, day, count, lastClickAt)
  VALUES (@id, @code, @day, 1, @ts)
  ON CONFLICT(id) DO UPDATE SET count = count + 1, lastClickAt = excluded.lastClickAt
`);
const stmtSeriesDaily = db.prepare("SELECT day, count FROM clicks_daily WHERE code = ? ORDER BY day DESC LIMIT 30");
const stmtAllLinks = db.prepare("SELECT * FROM links ORDER BY createdAt DESC");

// ---------- Express app ----------
const app = express();
app.use(express.json());
app.use(morgan("dev"));
app.use(rateLimit({ windowMs: 60_000, max: 100 }));

// ---------- Static Serving ----------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// index.html lives in src/, server runs from dist/
const rootDir = path.resolve(__dirname, "../src");

app.use(express.static(rootDir));

app.get("/", (_req, res) => {
  const filePath = path.join(rootDir, "index.html");
  if (!fs.existsSync(filePath)) {
    console.error("❌ index.html not found at", filePath);
    return res.status(404).send("index.html not found");
  }
  res.sendFile(filePath);
});

// ---------- API Routes ----------

// Create short link
app.post("/api/shorten", (req, res) => {
  const parsed = urlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { url, custom, expireAt } = parsed.data;
  const existing = stmtFindByTarget.get(url, nowMs()) as LinkRow | undefined;

  if (!custom && existing) {
    return res.json({
      code: existing.code,
      shortUrl: `${BASE_URL}/${existing.code}`,
      clicks: existing.clicks,
      lastClickAt: existing.lastClickAt || null
    });
  }

  let code = custom ?? makeCode(url);
  let attempt = 0;
  while (attempt < 5) {
    try {
      stmtInsertLink.run({
        code,
        targetUrl: url,
        createdAt: nowMs(),
        expireAt: expireAt ?? null,
        isCustom: custom ? 1 : 0
      });
      return res.status(201).json({ code, shortUrl: `${BASE_URL}/${code}`, clicks: 0 });
    } catch (e: any) {
      if (e.code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
        if (custom) return res.status(409).json({ error: "Alias already taken" });
        attempt++;
        code = makeCode(url, attempt);
      } else {
        return res.status(500).json({ error: "Database error" });
      }
    }
  }
  res.status(500).json({ error: "Could not generate code" });
});

// Redirect handler + analytics
app.get("/:code", (req, res) => {
  const code = req.params.code.trim();
  const row = stmtGetLink.get(code) as LinkRow | undefined;
  const ts = nowMs();
  if (!row) return res.status(404).send("Not found");
  if (row.expireAt && row.expireAt <= ts) return res.status(410).send("Expired");

  try {
    stmtUpdateClicks.run({ code, ts });
    stmtUpsertDaily.run({ id: `${code}#${ymd(ts)}`, code, day: ymd(ts), ts });
  } catch {}
  res.redirect(302, row.targetUrl);
});

// Analytics route
app.get("/api/:code/stats", (req, res) => {
  const code = req.params.code.trim();
  const link = stmtGetLink.get(code) as LinkRow | undefined;
  if (!link) return res.status(404).json({ error: "Not found" });
  const series = stmtSeriesDaily.all(code);
  res.json({
    code,
    shortUrl: `${BASE_URL}/${code}`,
    targetUrl: link.targetUrl,
    clicks: link.clicks,
    lastClickAt: link.lastClickAt ? new Date(link.lastClickAt).toISOString() : null,
    daily: series.map((r: any) => ({ day: r.day, count: r.count }))
  });
});

// List all links (optional)
app.get("/api/links", (_req, res) => {
  res.json(stmtAllLinks.all());
});

// ---------- Start ----------
app.listen(PORT, "0.0.0.0", () => console.log(`🚀 Running at ${BASE_URL}`));
