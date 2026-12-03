/**
 * Cloudflare Worker — Dashboard Refresh Proxy
 * Receives a POST from the dashboard and triggers the GitHub Actions build.
 * The GH_TOKEN secret is stored in Cloudflare (never exposed in the HTML).
 */

const REPO = 'AGwork-co/ag-it-dashboard';
const WORKFLOW = 'deploy.yml';
const ALLOWED_ORIGIN = 'https://agwork-co.github.io';
const WORKFLOW_PATH = `/repos/${REPO}/actions/workflows/${WORKFLOW}`;

export default {
  async fetch(request, env) {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(ALLOWED_ORIGIN) });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    const token = env.GH_TOKEN;
    if (!token) {
      return jsonResponse(500, { error: 'Server misconfigured' });
    }

    // GitHub disables scheduled workflows on a public repo after 60 days
    // without a commit or pull request. This repo does not commit the built
    // dashboard, so dispatch starts failing with 422 until the workflow is
    // enabled again. Only the inactivity case is turned back on here.
    let res = await dispatchWorkflow(token);
    if (res.status === 204) return jsonResponse(200, { ok: true });

    const detail = await res.text();
    if (isDisabledWorkflow(res.status, detail)) {
      const recovered = await enableIfInactive(token);
      if (recovered.ok) {
        res = await dispatchWorkflow(token);
        if (res.status === 204) return jsonResponse(200, { ok: true });
        const retryDetail = await res.text();
        return jsonResponse(502, {
          error: `GitHub returned ${res.status}`,
          detail: retryDetail
        });
      }
      return jsonResponse(502, { error: recovered.error, detail: recovered.detail });
    }

    return jsonResponse(502, { error: `GitHub returned ${res.status}`, detail });
  }
};

function ghHeaders(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'AG-Dashboard-Refresh',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

function dispatchWorkflow(token) {
  return fetch(`https://api.github.com${WORKFLOW_PATH}/dispatches`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main' })
  });
}

function isDisabledWorkflow(status, detail) {
  return status === 422 && /disabled workflow/i.test(detail);
}

async function enableIfInactive(token) {
  const infoRes = await fetch(`https://api.github.com${WORKFLOW_PATH}`, {
    headers: ghHeaders(token)
  });
  const infoText = await infoRes.text();
  if (!infoRes.ok) {
    return {
      ok: false,
      error: 'The deploy workflow is disabled, and GitHub did not return its status. A repo admin needs to enable “Build & Deploy Dashboard” in Actions.',
      detail: infoText
    };
  }

  let state = '';
  try { state = JSON.parse(infoText).state || ''; } catch { /* keep state empty */ }

  if (state !== 'disabled_inactivity') {
    return {
      ok: false,
      error: `The deploy workflow is ${state || 'disabled'}. A repo admin needs to enable “Build & Deploy Dashboard” in Actions.`,
      detail: infoText
    };
  }

  const enableRes = await fetch(`https://api.github.com${WORKFLOW_PATH}/enable`, {
    method: 'PUT',
    headers: ghHeaders(token)
  });
  if (enableRes.status !== 204) {
    const enableDetail = await enableRes.text();
    return {
      ok: false,
      error: 'GitHub turned the deploy workflow off after 60 days without repository activity, and the refresh service could not turn it back on. A repo admin needs to enable “Build & Deploy Dashboard” in Actions.',
      detail: enableDetail
    };
  }

  return { ok: true };
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(ALLOWED_ORIGIN) }
  });
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}
