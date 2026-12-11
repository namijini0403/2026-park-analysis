// Teacher-portal SSO plus an email allowlist in front of the whole app.
// Only /health stays public (Railway health check). Everything else, including
// /update-center and /api/update-center/*, needs a portal session whose email is
// in the allowlist. An empty or missing allowlist lets nobody in.
const {createPortalGuard} = require('./portal-guard.cjs');

const DENIED = '이 앱은 지정된 계정만 사용할 수 있습니다.';
const PORTAL = 'https://t.seokam.es.kr';

function parseAllowedEmails(value) {
  return new Set(String(value || '').split(',').map(email => email.trim().toLowerCase()).filter(email => email.includes('@')));
}

function createAllowlistGate({allowedEmails = new Set(), portal = PORTAL, ...guardOptions}) {
  const guard = createPortalGuard({...guardOptions, portal, allowNativeAuth: false});
  const headers = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'};
  function deny(req, res, status, code) {
    const html = (req.method === 'GET' || req.method === 'HEAD') && String(req.headers.accept || '').includes('text/html');
    if (html) {
      res.writeHead(status, {...headers, 'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex"><title>권한이 없습니다</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;line-height:1.7;color:#222"><h1 style="font-size:1.4rem">권한이 없습니다</h1><p>${DENIED}</p><p><a href="${portal}/">교직원 포털로 돌아가기</a></p></body></html>`);
    } else {
      res.writeHead(status, {...headers, 'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify({error: code, message: DENIED}));
    }
    return false;
  }
  return async function gate(req, res) {
    if (!(await guard(req, res))) return false;
    const email = typeof req.portalUser?.email === 'string' ? req.portalUser.email.trim().toLowerCase() : '';
    if (!email) {
      delete req.portalUser;
      return deny(req, res, 401, 'portal_login_required');
    }
    if (!allowedEmails.has(email)) {
      delete req.portalUser;
      return deny(req, res, 403, 'not_allowed');
    }
    return true;
  };
}

module.exports = {createAllowlistGate, parseAllowedEmails, DENIED};
