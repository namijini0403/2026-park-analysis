/**
 * Railway deployment server.
 *
 * - POST/OPTIONS /api/ai-explainer-v2  -> delegates to the Vercel-style handler
 *   in api/ai-explainer-v2.js (JSON body pre-parsed into req.body, UTF-8).
 * - /api/update-center/*               -> delegates to api/update-center.js
 *   (P4 update-center admin API: events/audit/versions/scan/approve/hold/rollback).
 * - GET/HEAD /update-center            -> serves update-center.html from the repo
 *   root directly (no-cache), so the admin page works in dev without a build step
 *   too; also copied into vercel_public/ by build_vercel_static.mjs for prod.
 * - Everything else                    -> static files from vercel_public/
 *   (built by `npm run build:vercel`), index.html as directory default.
 *
 * Zero external dependencies (node:http only). Node >= 20.
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require('node:crypto');

require("./api/_env.js"); // 로컬 개발: 리포 루트 .env → 워크스페이스 루트 .env (운영은 Railway Variables)
const aiExplainerHandler = require("./api/ai-explainer-v2.js");
// Daily upstream checks by default; explicit 0 and saved runtime settings still win.
process.env.UPDATE_CENTER_SCAN_INTERVAL_MIN ??= '1440';
// Server-generated analysis bundles include the existing 37MB school analysis file.
// Public uploads keep their separate 25MB input limit.
process.env.UPDATE_CENTER_MAX_FILE_BYTES ??= String(64*1024*1024);
process.env.UPDATE_CENTER_MAX_VERSION_BYTES ??= String(256*1024*1024);
const analysisHandler = require("./api/analysis.js");
const chatHandler = require('./api/chat.js');
const schoolSummaryHandler = require('./api/school-summary.js');
const schoolProfileHandler = require('./api/school-profile.js');
const domainStatsHandler = require('./api/domain-stats.js');
const updateCenterHandler = require("./api/update-center.js");

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const STATIC_ROOT = path.join(__dirname, "vercel_public");
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB, API payloads are small
// 업데이트 센터 수동 업로드(base64 JSON)만 별도 한도 — 원본 25MB ≈ base64 34MB
const UPLOAD_BODY_BYTES = Number(process.env.UPDATE_CENTER_MAX_UPLOAD_BODY_BYTES || 40 * 1024 * 1024);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".geojson": "application/geo+json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".map": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error("Payload too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error("Invalid JSON body");
    error.statusCode = 400;
    throw error;
  }
}

async function handleApi(req, res, handler = aiExplainerHandler, maxBytes = MAX_BODY_BYTES) {
  try {
    if (req.method === "POST") {
      // Vercel parses JSON bodies into req.body; reproduce that here.
      req.body = await readJsonBody(req, maxBytes);
    }
    await handler(req, res);
  } catch (error) {
    const statusCode = error && error.statusCode ? error.statusCode : 500;
    if (!res.headersSent) {
      sendJson(res, statusCode, {
        answerable: false,
        blocked_reason:
          statusCode === 400
            ? "요청 본문(JSON)을 해석할 수 없습니다."
            : statusCode === 413
              ? "요청 본문이 너무 큽니다."
              : "서버 내부 오류가 발생했습니다.",
      });
    } else {
      res.end();
    }
    if (statusCode >= 500) console.error("[api] handler error:", error);
  }
}

async function handleUpdateCenter(req, res) {
  try {
    if (req.method === "POST") {
      const isUpload = /^\/api\/update-center\/(upload|documents\/import)/.test(String(req.url || ""));
      req.body = await readJsonBody(req, isUpload ? UPLOAD_BODY_BYTES : MAX_BODY_BYTES);
    }
    await updateCenterHandler(req, res);
  } catch (error) {
    const statusCode = error && error.statusCode ? error.statusCode : 500;
    if (!res.headersSent) {
      sendJson(res, statusCode, {
        error:
          statusCode === 400
            ? "요청 본문(JSON)을 해석할 수 없습니다."
            : statusCode === 413
              ? "요청 본문이 너무 큽니다."
              : "서버 내부 오류가 발생했습니다.",
      });
    } else {
      res.end();
    }
    if (statusCode >= 500) console.error("[api] update-center handler error:", error);
  }
}

function cacheControlFor(urlPath) {
  // Mirror vercel.json header rules.
  if (/^\/ui-preview\/dist\/assets\//.test(urlPath)) {
    return "public, max-age=31536000, immutable";
  }
  if (/^\/data_processed\//.test(urlPath)) {
    return "public, max-age=0, must-revalidate";
  }
  return null;
}

function serveStatic(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end("Method Not Allowed");
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.statusCode = 400;
    res.end("Bad Request");
    return;
  }

  let filePath = path.normalize(path.join(STATIC_ROOT, urlPath));
  if (filePath !== STATIC_ROOT && !filePath.startsWith(STATIC_ROOT + path.sep)) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }

  let stats;
  try {
    stats = fs.statSync(filePath);
    if (stats.isDirectory()) {
      filePath = path.join(filePath, "index.html");
      stats = fs.statSync(filePath);
    }
  } catch {
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.statusCode = 200;
  res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
  res.setHeader("Content-Length", stats.size);
  const cacheControl = cacheControlFor(urlPath);
  if (cacheControl) res.setHeader("Cache-Control", cacheControl);

  if (req.method === "HEAD") {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

function serveUpdateCenterPage(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end("Method Not Allowed");
    return;
  }
  const filePath = path.join(__dirname, "update-center.html");
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Not Found");
    return;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Content-Length", stats.size);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

// Portal SSO + PARK_ALLOWED_EMAILS for every path except GET/HEAD /health
// (answered inside the guard). Empty or missing list = nobody gets in.
const {createAllowlistGate, parseAllowedEmails} = require('./portal-allowlist.cjs');
const allowedEmails = parseAllowedEmails(process.env.PARK_ALLOWED_EMAILS);
if (!allowedEmails.size) console.warn('[auth] PARK_ALLOWED_EMAILS 미설정 — 모든 사용자 접근이 차단됩니다');
const portalGuard = createAllowlistGate({allowedEmails,app:'beyond',origin:'https://park-analysis-web-production.up.railway.app'});
const server = http.createServer(async (req, res) => {
  if (!(await portalGuard(req, res))) return;
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (!req.portalUser) {
    if (pathname.startsWith('/api/')) return sendJson(res,401,{error:'portal_login_required'});
    res.writeHead(302,{Location:'/__portal/start','Cache-Control':'no-store'});res.end();return;
  }
  if(pathname==='/api/google-places-config')return require('./api/google-places-config')(req,res);
  if(pathname==='/api/data-revision'&&(req.method==='GET'||req.method==='HEAD')){
    const active=path.join(process.env.UPDATE_CENTER_HOME||path.join(__dirname,'data/update_center'),'active.json');
    const content=fs.existsSync(active)?fs.readFileSync(active):Buffer.from('initial');
    res.setHeader('Cache-Control','no-store');
    return sendJson(res,200,{revision:crypto.createHash('sha256').update(content).digest('hex')});
  }
  if (pathname === '/api/chat-upload') {
    handleApi(req,res,require('./api/chat-upload'),22*1024*1024);return;
  }
  if (pathname === "/api/analysis") {
    handleApi(req, res, analysisHandler);
    return;
  }
  if (pathname === '/api/school-summary') {
    schoolSummaryHandler(req,res);
    return;
  }
  if (pathname === '/api/school-profile') {
    schoolProfileHandler(req,res);
    return;
  }
  if (pathname === '/api/domain-stats') {
    domainStatsHandler(req,res);
    return;
  }
  if (['/api/chat','/api/ai-explainer','/api/ai-explainer-v2'].includes(pathname)) {
    handleApi(req, res, chatHandler);
    return;
  }
  if (pathname.startsWith("/api/update-center/")) {
    handleUpdateCenter(req, res);
    return;
  }
  if (pathname === "/update-center") {
    serveUpdateCenterPage(req, res);
    return;
  }
  serveStatic(req, res);
});

async function startServer() {
  // Restore complete published bundles before accepting map/analysis requests.
  const restored=await updateCenterHandler.restoreStartupState();
  if(restored?.errors?.length)throw Error('Active data restore failed: '+restored.errors.join('; '));
  // Startup refreshes are best-effort: the git deployment already ships prebuilt outputs, and the Railway
  // container has no Python, so a missing interpreter must not take the whole service down.
  for(const [label,step] of [['observed policy cards',()=>require('./scripts/policy_cards/observed_cards.cjs').apply(__dirname)],['enrollment release merge',()=>require('./scripts/education/merge_enrollment_release.cjs').applyEnrollmentRelease(STATIC_ROOT)]]){
    try{step();}catch(error){console.warn(`[startup] ${label} skipped: ${error.message} — serving prebuilt outputs`);}
  }
  server.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
  console.log(`Static root: ${STATIC_ROOT}`);

  // 기동 복원. Railway 컨테이너 파일시스템은 재배포마다 초기화되므로, store(Postgres)에
  // 보존된 활성 버전의 파일을 data_processed/ 와 vercel_public/data_processed/ 로 다시
  // 반영한다. 어떤 store 백엔드로 붙었는지(store=postgres | store=file)도 여기서 남긴다.
  // 복원 실패는 절대 치명적이지 않다 — 로그만 남기고 git 배포본으로 계속 서비스한다.

  // 자동 감시(주기 스캔) 기동. UPDATE_CENTER_SCAN_INTERVAL_MIN 이 없거나 0이고
  // 런타임 설정(POST /api/update-center/schedule)도 없으면 꺼진 채로 유지된다.
  // 기동 실패는 로그만 남기고 서버를 죽이지 않는다.
  if (typeof updateCenterHandler.startScheduler === "function") {
    updateCenterHandler
      .startScheduler()
      .then((effective) => {
        if (effective && effective.enabled) {
          console.log(`[update-center] 자동 감시 ON — ${effective.interval_min}분 주기 (${effective.source})`);
        } else {
          console.log("[update-center] 자동 감시 OFF (UPDATE_CENTER_SCAN_INTERVAL_MIN 미설정/0)");
        }
      })
      .catch((error) => {
        console.error("[update-center] 자동 감시 기동 중 예외:", error && error.message);
      });
  }
});
}
startServer().catch(error=>{console.error('[startup]',error.message);process.exitCode=1;});
