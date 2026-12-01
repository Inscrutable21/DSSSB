const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { put, del, get } = require("@vercel/blob");

// Load backend/.env without external dependencies
const ENV_FILE = path.join(__dirname, ".env");
if (fs.existsSync(ENV_FILE)) {
  const lines = fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eqIdx = trimmed.indexOf("=");
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const PORT = Number(process.env.PORT) || 5000;
const IS_PROD = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN || "";
const USE_BLOB = Boolean(
  BLOB_TOKEN || process.env.BLOB_STORE_ID || process.env.VERCEL_OIDC_TOKEN
);
const BLOB_OPTS = BLOB_TOKEN ? { token: BLOB_TOKEN } : {};

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const DATA_FILE = path.join(DATA_DIR, "lectures.json");
const ADMIN_FILE = path.join(DATA_DIR, "admin.json");
const SECRET_FILE = path.join(DATA_DIR, ".session_secret");
const AUDIT_LOG_FILE = path.join(DATA_DIR, "security.log");
const UPLOADS_DIR = path.join(ROOT_DIR, "uploads");
const FRONTEND_DIR = path.resolve(ROOT_DIR, "..", "frontend");
const BLOB_META_KEY = "data/lectures.json";

const ALLOWED_ORIGINS = new Set(
  (
    process.env.ALLOWED_ORIGINS ||
    `http://localhost:${PORT},http://127.0.0.1:${PORT},http://localhost:5500,http://127.0.0.1:5500`
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB

const loginAttempts = new Map();
const revokedTokens = new Map(); // jti -> exp

if (!process.env.VERCEL) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, "[]", "utf8");
  }
}

function auditLog(event, details = {}) {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...details,
  });
  if (process.env.VERCEL) {
    console.log("[AUDIT]", entry);
  } else {
    fs.appendFile(AUDIT_LOG_FILE, entry + "\n", () => {});
  }
}

function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  if (!process.env.VERCEL && fs.existsSync(SECRET_FILE)) {
    return fs.readFileSync(SECRET_FILE, "utf8").trim();
  }
  const secret = crypto.randomBytes(32).toString("hex");
  if (!process.env.VERCEL) {
    fs.writeFileSync(SECRET_FILE, secret, "utf8");
  }
  return secret;
}
const SESSION_SECRET = getSessionSecret();

function hashPassword(password, salt) {
  return crypto
    .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
    .toString("hex");
}

function ensureAdminAccount() {
  if (process.env.ADMIN_USER && process.env.ADMIN_PASSWORD) {
    const salt = crypto
      .createHmac("sha256", SESSION_SECRET)
      .update(process.env.ADMIN_USER)
      .digest("hex")
      .slice(0, 32);
    return {
      username: process.env.ADMIN_USER,
      salt,
      passwordHash: hashPassword(process.env.ADMIN_PASSWORD, salt),
    };
  }
  if (!process.env.VERCEL && fs.existsSync(ADMIN_FILE)) {
    return JSON.parse(fs.readFileSync(ADMIN_FILE, "utf8"));
  }
  const username = "admin";
  const salt = crypto.randomBytes(16).toString("hex");
  const record = {
    username,
    salt,
    passwordHash: hashPassword("GfG@Admin2026", salt),
  };
  if (!process.env.VERCEL) {
    fs.writeFileSync(ADMIN_FILE, JSON.stringify(record, null, 2), "utf8");
  }
  return record;
}
ensureAdminAccount();

function verifyCredentials(username, password) {
  const admin = ensureAdminAccount();
  const userBuf = Buffer.from(String(username || ""));
  const storedUserBuf = Buffer.from(admin.username);
  const userMatch =
    userBuf.length === storedUserBuf.length &&
    crypto.timingSafeEqual(userBuf, storedUserBuf);

  const candidateHash = Buffer.from(
    hashPassword(String(password || ""), admin.salt),
    "hex"
  );
  const storedHash = Buffer.from(admin.passwordHash, "hex");
  const passMatch =
    candidateHash.length === storedHash.length &&
    crypto.timingSafeEqual(candidateHash, storedHash);

  return userMatch && passMatch;
}

function createToken(username) {
  const jti = crypto.randomBytes(16).toString("hex");
  const csrf = crypto.randomBytes(24).toString("hex");
  const payload = {
    sub: username,
    role: "admin",
    exp: Date.now() + TOKEN_TTL_MS,
    jti,
    csrf,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(encoded)
    .digest("base64url");
  return { token: `${encoded}.${sig}`, csrf, exp: payload.exp };
}

function cleanupRevokedTokens() {
  const now = Date.now();
  for (const [jti, exp] of revokedTokens.entries()) {
    if (now > exp) revokedTokens.delete(jti);
  }
}

function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [encoded, sig] = token.split(".");
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(encoded)
    .digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (
    sigBuf.length !== expBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expBuf)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    );
    if (!payload.exp || Date.now() > payload.exp || payload.role !== "admin") {
      return null;
    }
    cleanupRevokedTokens();
    if (revokedTokens.has(payload.jti)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const cookies = {};
  header.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = decodeURIComponent(pair.slice(idx + 1).trim());
    if (key) cookies[key] = val;
  });
  return cookies;
}

function requireAdmin(req, res, checkCsrf = false) {
  const cookies = parseCookies(req);
  const token = cookies.gfg_admin_session || "";
  const payload = verifyToken(token);
  if (!payload) {
    sendJson(req, res, 401, { error: "Unauthorized. Admin sign-in required." });
    return null;
  }

  if (checkCsrf) {
    const csrfHeader = String(req.headers["x-csrf-token"] || "");
    const csrfBuf = Buffer.from(csrfHeader);
    const expectedBuf = Buffer.from(payload.csrf || "");
    if (
      csrfBuf.length === 0 ||
      csrfBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(csrfBuf, expectedBuf)
    ) {
      auditLog("CSRF_REJECTED", { ip: req.socket?.remoteAddress, user: payload.sub });
      sendJson(req, res, 403, { error: "Forbidden. Invalid CSRF token." });
      return null;
    }
  }
  return payload;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-CSRF-Token",
    "Access-Control-Allow-Credentials": "true",
  };
  if (
    origin &&
    (ALLOWED_ORIGINS.has(origin) || origin.endsWith(".vercel.app"))
  ) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function securityHeaders(req, extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' https://fonts.googleapis.com 'unsafe-inline'",
      "font-src 'self' https://fonts.gstatic.com",
      "frame-src 'self' https://*.public.blob.vercel-storage.com",
      "object-src 'self' https://*.public.blob.vercel-storage.com",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
    ...corsHeaders(req),
    ...extra,
  };
}

function buildCookie(name, value, { httpOnly = true, maxAgeSec = 7200 } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${maxAgeSec}`,
    "SameSite=Strict",
  ];
  if (httpOnly) parts.push("HttpOnly");
  if (IS_PROD) parts.push("Secure");
  return parts.join("; ");
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

async function readLectures() {
  if (USE_BLOB) {
    try {
      const result = await get(BLOB_META_KEY, {
        access: "private",
        ...BLOB_OPTS,
      });
      if (!result || result.statusCode !== 200 || !result.stream) return [];
      const raw = await new Response(result.stream).text();
      const listData = JSON.parse(raw);
      return Array.isArray(listData)
        ? listData.sort((a, b) => Number(a.lectureNumber) - Number(b.lectureNumber))
        : [];
    } catch {
      return [];
    }
  }

  try {
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const listData = JSON.parse(raw);
    return Array.isArray(listData)
      ? listData.sort((a, b) => Number(a.lectureNumber) - Number(b.lectureNumber))
      : [];
  } catch {
    return [];
  }
}

async function writeLectures(lectures) {
  const sorted = [...lectures].sort(
    (a, b) => Number(a.lectureNumber) - Number(b.lectureNumber)
  );
  if (USE_BLOB) {
    await put(BLOB_META_KEY, JSON.stringify(sorted, null, 2), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
      ...BLOB_OPTS,
    });
    return sorted;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(sorted, null, 2), "utf8");
  return sorted;
}

function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(
    statusCode,
    securityHeaders(req, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    })
  );
  res.end(JSON.stringify(payload));
}

function slugify(text) {
  return (
    String(text || "lecture")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "lecture"
  );
}

function parseMultipart(bodyBuffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new Error("Missing multipart boundary");
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const parts = [];

  let pos = bodyBuffer.indexOf(boundaryBuf);
  while (pos !== -1) {
    const start = pos + boundaryBuf.length;
    if (bodyBuffer.slice(start, start + 2).toString() === "--") break;
    const nextPos = bodyBuffer.indexOf(boundaryBuf, start);
    if (nextPos === -1) break;

    let part = bodyBuffer.slice(start + 2, nextPos - 2);
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd !== -1) {
      const headerStr = part.slice(0, headerEnd).toString("utf8");
      const contentBuf = part.slice(headerEnd + 4);

      const nameMatch = headerStr.match(/name="([^"]+)"/i);
      const filenameMatch = headerStr.match(/filename="([^"]*)"/i);
      if (nameMatch) {
        parts.push({
          name: nameMatch[1],
          filename: filenameMatch ? filenameMatch[1] : null,
          data: contentBuf,
        });
      }
    }
    pos = nextPos;
    if (parts.length > 10) {
      throw new Error("Too many multipart fields");
    }
  }

  const fields = {};
  const files = {};
  for (const p of parts) {
    if (p.filename !== null) {
      files[p.name] = { filename: p.filename, data: p.data };
    } else {
      fields[p.name] = p.data.toString("utf8").trim();
    }
  }
  return { fields, files };
}

function collectBody(req, maxBytes = MAX_PDF_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Payload exceeds limit (${Math.round(maxBytes / 1024 / 1024)}MB)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function serveStaticFile(req, res, filePath, extraHeaders = {}) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, securityHeaders(req, { "Content-Type": "text/plain; charset=utf-8" }));
    res.end("Not Found");
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(
    200,
    securityHeaders(req, { "Content-Type": contentType, ...extraHeaders })
  );
  fs.createReadStream(filePath).pipe(res);
}

async function handler(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = decodeURIComponent(urlObj.pathname);
  const clientIp =
    req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown";

  if (req.method === "OPTIONS") {
    res.writeHead(204, securityHeaders(req));
    res.end();
    return;
  }

  // Health Check
  if (req.method === "GET" && pathname === "/api/health") {
    sendJson(req, res, 200, {
      status: "ok",
      storage: USE_BLOB ? "vercel-blob" : "local-fs",
    });
    return;
  }

  // Admin Login
  if (req.method === "POST" && pathname === "/api/admin/login") {
    const now = Date.now();
    const record = loginAttempts.get(clientIp) || {
      count: 0,
      resetAt: now + LOCKOUT_WINDOW_MS,
    };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + LOCKOUT_WINDOW_MS;
    }
    if (record.count >= MAX_LOGIN_ATTEMPTS) {
      const retrySec = Math.ceil((record.resetAt - now) / 1000);
      auditLog("LOGIN_LOCKED", { ip: clientIp });
      sendJson(
        req,
        res,
        429,
        { error: "Too many failed login attempts. Try again later." },
        { "Retry-After": String(retrySec) }
      );
      return;
    }

    try {
      const bodyBuf = await collectBody(req, 16 * 1024);
      const { username, password } = JSON.parse(bodyBuf.toString("utf8") || "{}");

      if (!verifyCredentials(username, password)) {
        record.count += 1;
        loginAttempts.set(clientIp, record);
        auditLog("LOGIN_FAILED", { ip: clientIp, attempts: record.count });
        sendJson(req, res, 401, { error: "Invalid credentials." });
        return;
      }

      loginAttempts.delete(clientIp);
      const { token, csrf } = createToken(username);
      auditLog("LOGIN_SUCCESS", { ip: clientIp, user: username });

      sendJson(
        req,
        res,
        200,
        { authenticated: true, username, csrfToken: csrf },
        {
          "Set-Cookie": buildCookie("gfg_admin_session", token, {
            httpOnly: true,
            maxAgeSec: Math.floor(TOKEN_TTL_MS / 1000),
          }),
        }
      );
    } catch {
      sendJson(req, res, 400, { error: "Invalid JSON login payload." });
    }
    return;
  }

  // Admin Session Verify
  if (req.method === "GET" && pathname === "/api/admin/verify") {
    const admin = requireAdmin(req, res, false);
    if (!admin) return;
    sendJson(req, res, 200, {
      valid: true,
      username: admin.sub,
      csrfToken: admin.csrf,
    });
    return;
  }

  // Admin Logout
  if (req.method === "POST" && pathname === "/api/admin/logout") {
    const admin = requireAdmin(req, res, true);
    if (!admin) return;
    revokedTokens.set(admin.jti, admin.exp);
    auditLog("LOGOUT", { ip: clientIp, user: admin.sub });
    sendJson(
      req,
      res,
      200,
      { loggedOut: true },
      {
        "Set-Cookie": buildCookie("gfg_admin_session", "", {
          httpOnly: true,
          maxAgeSec: 0,
        }),
      }
    );
    return;
  }

  // GET /api/lectures -> Public read-only Table of Contents for Students
  if (req.method === "GET" && pathname === "/api/lectures") {
    const lectures = (await readLectures()).map((item) => {
      if (USE_BLOB) {
        const hasBlob = Boolean(
          item.blobUrl ||
            item.blobPathname ||
            (item.pdfUrl && item.pdfUrl.startsWith("https://"))
        );
        const safeName = path.basename(item.blobPathname || item.filename || "");
        return {
          ...item,
          pdfUrl: safeName ? `/api/uploads/${safeName}` : item.pdfUrl,
          fileExists: hasBlob,
        };
      }
      const diskPath = path.join(UPLOADS_DIR, path.basename(item.filename || ""));
      return {
        ...item,
        fileExists: Boolean(item.filename && fs.existsSync(diskPath)),
      };
    });
    sendJson(req, res, 200, { lectures });
    return;
  }

  // POST or PUT /api/lectures -> PROTECTED Admin-only PDF upload
  if ((req.method === "POST" || req.method === "PUT") && pathname === "/api/lectures") {
    const admin = requireAdmin(req, res, true);
    if (!admin) return;

    try {
      const contentType = req.headers["content-type"] || "";
      if (!contentType.includes("multipart/form-data")) {
        sendJson(req, res, 400, {
          error: "Use multipart/form-data with fields: lectureNumber, title, and pdf",
        });
        return;
      }

      const bodyBuffer = await collectBody(req, MAX_PDF_BYTES);
      const { fields, files } = parseMultipart(bodyBuffer, contentType);
      const lectureNumber = Number(fields.lectureNumber);
      const title = (fields.title || "").replace(/[\u0000-\u001F\u007F]/g, "").trim();
      const pdfFile = files.pdf || files.file;

      if (!Number.isInteger(lectureNumber) || lectureNumber < 1 || lectureNumber > 1000) {
        sendJson(req, res, 400, { error: "lectureNumber must be an integer between 1 and 1000" });
        return;
      }
      if (!title || title.length > 150) {
        sendJson(req, res, 400, { error: "Lecture title is required (max 150 chars)" });
        return;
      }
      if (!pdfFile || !pdfFile.data || pdfFile.data.length === 0) {
        sendJson(req, res, 400, { error: "PDF file is required (field name: pdf)" });
        return;
      }

      const isPdfMagic = pdfFile.data.slice(0, 5).toString("ascii") === "%PDF-";
      const hasEof = pdfFile.data.slice(-1024).toString("latin1").includes("%%EOF");
      if (
        (pdfFile.filename && !pdfFile.filename.toLowerCase().endsWith(".pdf")) ||
        !isPdfMagic ||
        !hasEof
      ) {
        auditLog("INVALID_UPLOAD_BLOCKED", { ip: clientIp, user: admin.sub });
        sendJson(req, res, 400, { error: "Invalid file. Only genuine PDF documents are allowed." });
        return;
      }

      const lectures = await readLectures();
      const existingIdx = lectures.findIndex(
        (l) => Number(l.lectureNumber) === lectureNumber
      );
      const allowReplace = req.method === "PUT" || fields.replace === "true";

      if (existingIdx !== -1 && !allowReplace) {
        const existingItem = lectures[existingIdx];
        const hasExistingFile = USE_BLOB
          ? Boolean(
              existingItem.blobUrl ||
                existingItem.blobPathname ||
                (existingItem.pdfUrl && existingItem.pdfUrl.startsWith("https://"))
            )
          : fs.existsSync(path.join(UPLOADS_DIR, path.basename(existingItem.filename || "")));
        if (hasExistingFile) {
          sendJson(req, res, 409, {
            error: `Lecture ${lectureNumber} already exists. Use a different lecture number or confirm replacement.`,
          });
          return;
        }
      }

      const safeFilename = `lecture-${lectureNumber}-${slugify(title)}.pdf`;
      let pdfUrl = `/uploads/${safeFilename}`;
      let blobUrl = undefined;
      let blobPathname = undefined;

      if (USE_BLOB) {
        const blob = await put(`uploads/${safeFilename}`, pdfFile.data, {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: "application/pdf",
          ...BLOB_OPTS,
        });
        blobUrl = blob.url;
        blobPathname = blob.pathname || `uploads/${safeFilename}`;
        pdfUrl = `/api/uploads/${safeFilename}`;
      } else {
        fs.writeFileSync(path.join(UPLOADS_DIR, safeFilename), pdfFile.data);
      }

      const entry = {
        lectureNumber,
        title,
        filename: safeFilename,
        pdfUrl,
        ...(blobUrl ? { blobUrl, blobPathname } : {}),
        uploadedAt: new Date().toISOString(),
      };

      if (existingIdx !== -1) {
        lectures[existingIdx] = entry;
      } else {
        lectures.push(entry);
      }

      const updated = await writeLectures(lectures);
      auditLog("LECTURE_UPLOADED", {
        ip: clientIp,
        user: admin.sub,
        lectureNumber,
        filename: safeFilename,
      });

      sendJson(req, res, 201, {
        message: `Lecture ${lectureNumber} saved successfully`,
        lecture: { ...entry, fileExists: true },
        lectures: updated,
      });
    } catch (err) {
      sendJson(req, res, 500, { error: err.message || "Failed to upload lecture" });
    }
    return;
  }

  // PATCH /api/lectures/:lectureNumber -> PROTECTED Admin-only metadata edit
  if (req.method === "PATCH" && pathname.startsWith("/api/lectures/")) {
    const admin = requireAdmin(req, res, true);
    if (!admin) return;

    const origNum = Number(pathname.replace("/api/lectures/", ""));
    if (!Number.isInteger(origNum) || origNum < 1) {
      sendJson(req, res, 400, { error: "Invalid lectureNumber" });
      return;
    }

    try {
      const bodyBuf = await collectBody(req, 16 * 1024);
      const body = JSON.parse(bodyBuf.toString("utf8") || "{}");
      const newNum =
        body.newLectureNumber !== undefined
          ? Number(body.newLectureNumber)
          : origNum;
      const newTitle = String(body.title || "")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim();

      if (!Number.isInteger(newNum) || newNum < 1 || newNum > 1000) {
        sendJson(req, res, 400, {
          error: "lectureNumber must be an integer between 1 and 1000",
        });
        return;
      }
      if (!newTitle || newTitle.length > 150) {
        sendJson(req, res, 400, {
          error: "Lecture title is required (max 150 chars)",
        });
        return;
      }

      const lectures = await readLectures();
      const idx = lectures.findIndex((l) => Number(l.lectureNumber) === origNum);
      if (idx === -1) {
        sendJson(req, res, 404, { error: `Lecture ${origNum} not found` });
        return;
      }

      if (
        newNum !== origNum &&
        lectures.some((l) => Number(l.lectureNumber) === newNum)
      ) {
        sendJson(req, res, 409, {
          error: `Lecture ${newNum} already exists. Choose a different number.`,
        });
        return;
      }

      const current = lectures[idx];
      let updatedFilename = current.filename;
      let updatedUrl = current.pdfUrl;

      if (!USE_BLOB && current.filename) {
        const oldPath = path.join(UPLOADS_DIR, path.basename(current.filename));
        const nextFilename = `lecture-${newNum}-${slugify(newTitle)}.pdf`;
        const nextPath = path.join(UPLOADS_DIR, nextFilename);
        if (fs.existsSync(oldPath) && oldPath !== nextPath) {
          fs.renameSync(oldPath, nextPath);
        }
        updatedFilename = nextFilename;
        updatedUrl = `/uploads/${nextFilename}`;
      }

      lectures[idx] = {
        ...current,
        lectureNumber: newNum,
        title: newTitle,
        filename: updatedFilename,
        pdfUrl: updatedUrl,
        updatedAt: new Date().toISOString(),
      };

      const updated = await writeLectures(lectures);
      auditLog("LECTURE_EDITED", {
        ip: clientIp,
        user: admin.sub,
        from: origNum,
        to: newNum,
        title: newTitle,
      });
      sendJson(req, res, 200, {
        message: `Lecture ${newNum} updated successfully`,
        lecture: lectures[idx],
        lectures: updated,
      });
    } catch {
      sendJson(req, res, 400, { error: "Invalid JSON payload" });
    }
    return;
  }

  // DELETE /api/lectures/:lectureNumber -> PROTECTED Admin-only
  if (req.method === "DELETE" && pathname.startsWith("/api/lectures/")) {
    const admin = requireAdmin(req, res, true);
    if (!admin) return;

    const num = Number(pathname.replace("/api/lectures/", ""));
    if (!Number.isInteger(num) || num < 1) {
      sendJson(req, res, 400, { error: "Invalid lectureNumber" });
      return;
    }
    const lectures = await readLectures();
    const target = lectures.find((l) => Number(l.lectureNumber) === num);
    if (!target) {
      sendJson(req, res, 404, { error: `Lecture ${num} not found` });
      return;
    }
    const remaining = lectures.filter((l) => Number(l.lectureNumber) !== num);
    await writeLectures(remaining);

    const deleteTarget =
      target.blobUrl ||
      target.blobPathname ||
      (target.pdfUrl && target.pdfUrl.startsWith("https://") ? target.pdfUrl : null);

    if (USE_BLOB && deleteTarget) {
      try {
        await del(deleteTarget, { ...BLOB_OPTS });
      } catch {
        // Ignore if blob was already removed
      }
    } else if (target.filename) {
      const diskPath = path.join(UPLOADS_DIR, path.basename(target.filename));
      if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
    }

    auditLog("LECTURE_DELETED", { ip: clientIp, user: admin.sub, lectureNumber: num });
    sendJson(req, res, 200, { message: `Lecture ${num} deleted`, lectures: remaining });
    return;
  }

  // Serve uploaded PDFs from /api/uploads/<filename> (Private Vercel Blob) or /uploads/<filename> (local)
  if (
    req.method === "GET" &&
    (pathname.startsWith("/api/uploads/") || pathname.startsWith("/uploads/"))
  ) {
    const rel = path.basename(pathname);
    if (!rel.toLowerCase().endsWith(".pdf")) {
      res.writeHead(400, securityHeaders(req));
      res.end("Invalid file");
      return;
    }

    const isDownload = urlObj.searchParams.get("download") === "1";
    const disposition = isDownload
      ? `attachment; filename="${rel}"`
      : `inline; filename="${rel}"`;

    if (USE_BLOB) {
      try {
        const result = await get(`uploads/${rel}`, {
          access: "private",
          ...BLOB_OPTS,
        });
        if (!result || result.statusCode !== 200 || !result.stream) {
          res.writeHead(404, securityHeaders(req));
          res.end("PDF Not Found");
          return;
        }
        const buf = Buffer.from(await new Response(result.stream).arrayBuffer());
        res.writeHead(
          200,
          securityHeaders(req, {
            "Content-Type": "application/pdf",
            "Content-Length": buf.length,
            "Content-Disposition": disposition,
            "Cache-Control": "private, max-age=300",
          })
        );
        res.end(buf);
      } catch {
        res.writeHead(500, securityHeaders(req));
        res.end("Failed to load PDF");
      }
      return;
    }

    serveStaticFile(req, res, path.join(UPLOADS_DIR, rel), {
      "Content-Disposition": disposition,
    });
    return;
  }

  // Serve Frontend static files locally
  if (req.method === "GET") {
    const target = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(FRONTEND_DIR, target);
    if (!resolved.startsWith(FRONTEND_DIR)) {
      res.writeHead(403, securityHeaders(req));
      res.end("Forbidden");
      return;
    }
    serveStaticFile(req, res, resolved);
    return;
  }

  res.writeHead(404, securityHeaders(req));
  res.end("Not Found");
}

if (require.main === module) {
  const server = http.createServer(handler);
  server.listen(PORT, () => {
    console.log(
      `GfG Data Science Portal running at http://localhost:${PORT} (storage: ${
        USE_BLOB ? "Vercel Blob" : "local fs"
      })`
    );
  });
}

module.exports = handler;
