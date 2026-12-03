// Supabase Edge Function: hub-auth-api
// Runs on the Identity Provider & Stamp Tracker project (chrtqjkiisonqyfovcih).
// Manages shared GDG Hub identity summaries, time-limited instructor invitations,
// track/session assignments, and staff access revocations with full audit attribution.

const DEFAULT_HUB_URL = 'https://mazenhero.github.io/gdg-aastmt-hub/';
const DEFAULT_ATTENDANCE_API_URL = 'https://qmlqxpjglqwvsyhakzmv.supabase.co/functions/v1/attendance-api';
const DEFAULT_ATTENDANCE_API_KEY = 'sb_publishable_wouiQKZATOKEcOJnvuSPiw_WlS6te_9';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
};

class HttpError extends Error {
  statusCode: number;
  code?: string;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function assertUuid(value: unknown, label = 'ID'): string {
  const s = String(value || '').trim();
  if (!UUID_RE.test(s)) throw new HttpError(400, `Invalid ${label}`);
  return s;
}

function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function maskEmail(email: string): string {
  const clean = String(email || '').trim().toLowerCase();
  const [local, domain] = clean.split('@');
  if (!local || !domain) return '***';
  const shown = local.slice(0, Math.min(2, local.length));
  return `${shown}***@${domain}`;
}

function envConfig() {
  return {
    supabaseUrl: (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, ''),
    serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    hubUrl: (Deno.env.get('HUB_URL') || DEFAULT_HUB_URL).replace(/\/?$/, '/'),
    attendanceApiUrl: (Deno.env.get('ATTENDANCE_API_URL') || DEFAULT_ATTENDANCE_API_URL).replace(/\/+$/, ''),
    attendanceApiKey: Deno.env.get('ATTENDANCE_API_KEY') || DEFAULT_ATTENDANCE_API_KEY,
  };
}

async function dbRequest(path: string, init: RequestInit = {}) {
  const { supabaseUrl, serviceRoleKey } = envConfig();
  const res = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const rec = data as Record<string, string> | null;
    const msg = rec?.message || rec?.error || `Database error (${res.status})`;
    throw new HttpError(res.status >= 400 && res.status < 500 ? res.status : 500, msg, rec?.code);
  }
  return data;
}

async function authAdminRequest(path: string, init: RequestInit = {}) {
  const { supabaseUrl, serviceRoleKey } = envConfig();
  const res = await fetch(`${supabaseUrl}${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: res.ok, status: res.status, data };
}

async function verifyCaller(req: Request) {
  const { supabaseUrl, serviceRoleKey } = envConfig();
  const auth = req.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) throw new HttpError(401, 'Authentication required');

  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) throw new HttpError(401, 'Invalid or expired session');

  const authUser = (await res.json()) as {
    id: string;
    email?: string;
    email_confirmed_at?: string | null;
    user_metadata?: Record<string, unknown>;
  };
  if (!authUser?.id || !authUser?.email) {
    throw new HttpError(401, 'Invalid user session');
  }
  return { authUser, token };
}

async function findAuthUserByEmail(email: string) {
  const target = email.trim().toLowerCase();
  const res = await authAdminRequest(`/auth/v1/admin/users?page=1&per_page=50&filter=${encodeURIComponent(target)}`);
  if (!res.ok) return null;
  const users = Array.isArray((res.data as Record<string, unknown>)?.users)
    ? ((res.data as Record<string, unknown>).users as Array<Record<string, unknown>>)
    : [];
  return users.find((u) => String(u.email || '').trim().toLowerCase() === target) || null;
}

async function ensureUserProfile(authUser: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}) {
  const email = String(authUser.email || '').trim().toLowerCase();
  const existing = (await dbRequest(
    `user_profiles?user_id=eq.${encodeURIComponent(authUser.id)}&limit=1`,
  )) as Array<Record<string, unknown>>;
  if (existing[0]) return existing[0];

  const metaName = String(authUser.user_metadata?.display_name || authUser.user_metadata?.full_name || '').trim();
  const fallbackName = email.split('@')[0] || 'GDG Member';
  const displayName = (metaName || fallbackName).slice(0, 80);

  const inserted = (await dbRequest('user_profiles?on_conflict=user_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      user_id: authUser.id,
      email,
      display_name: displayName,
    }),
  })) as Array<Record<string, unknown>>;
  return inserted[0];
}

async function requireOperations(userId: string) {
  const rows = (await dbRequest(
    `staff_permissions?user_id=eq.${encodeURIComponent(userId)}&role=eq.operations&active=eq.true&revoked_at=is.null&limit=1`,
  )) as Array<Record<string, unknown>>;
  if (!rows[0]) {
    throw new HttpError(403, 'Operations role required', 'forbidden');
  }
  return rows[0];
}

async function writeAudit(actorId: string, action: string, details: Record<string, unknown>) {
  await dbRequest('audit_log', {
    method: 'POST',
    body: JSON.stringify({
      actor: actorId,
      action,
      details,
    }),
  });
}

async function buildAccessSummary(authUser: {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  user_metadata?: Record<string, unknown>;
}) {
  const profile = await ensureUserProfile(authUser);
  const email = String(authUser.email || '').trim().toLowerCase();
  const emailVerified = Boolean(authUser.email_confirmed_at);

  const [perms, trackAssigns, trackCatalog, sessionAssigns, sessions, invites] = await Promise.all([
    dbRequest(`staff_permissions?user_id=eq.${encodeURIComponent(authUser.id)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
    dbRequest(`track_assignments?user_id=eq.${encodeURIComponent(authUser.id)}&revoked_at=is.null&select=track_slug,assigned_at`) as Promise<Array<Record<string, unknown>>>,
    dbRequest('track_catalog?active=eq.true&order=name.asc') as Promise<Array<Record<string, unknown>>>,
    dbRequest(`session_instructors?staff_id=eq.${encodeURIComponent(authUser.id)}&select=session_id,assigned_at`) as Promise<Array<Record<string, unknown>>>,
    dbRequest('sessions?status=eq.open&order=session_date.desc,title.asc') as Promise<Array<Record<string, unknown>>>,
    emailVerified
      ? (dbRequest(
          `staff_invitations?email=eq.${encodeURIComponent(email)}&status=eq.pending&order=invited_at.desc&select=id,role,display_name,track_slugs,session_ids,expires_at,invited_at`,
        ) as Promise<Array<Record<string, unknown>>>)
      : Promise.resolve([]),
  ]);

  const perm = perms[0] || null;
  const isActiveStaff = Boolean(perm && perm.active === true && !perm.revoked_at);
  const isOperations = isActiveStaff && perm?.role === 'operations';

  const trackBySlug = new Map(trackCatalog.map((t) => [String(t.slug), t]));
  const sessionById = new Map(sessions.map((s) => [String(s.id), s]));

  const assignedTracks = isActiveStaff
    ? trackAssigns
        .map((a) => trackBySlug.get(String(a.track_slug)))
        .filter((t): t is Record<string, unknown> => Boolean(t))
        .map((t) => ({
          slug: t.slug,
          name: t.name,
          attendance_track_id: t.attendance_track_id ?? null,
        }))
    : [];

  const assignedSessions = isActiveStaff
    ? sessionAssigns
        .map((a) => sessionById.get(String(a.session_id)))
        .filter((s): s is Record<string, unknown> => Boolean(s))
        .map((s) => ({
          id: s.id,
          title: s.title,
          session_date: s.session_date,
          is_demo: Boolean(s.is_demo),
          status: s.status,
        }))
    : [];

  const nowMs = Date.now();
  const pendingInvitations = invites.filter((i) => Date.parse(String(i.expires_at)) > nowMs);

  const hasAttendanceAccess = isOperations || (isActiveStaff && assignedTracks.length > 0);
  const hasStampAccess = isOperations || (isActiveStaff && assignedSessions.length > 0);

  return {
    user_id: authUser.id,
    email,
    email_verified: emailVerified,
    display_name: String(profile?.display_name || email.split('@')[0] || email),
    student_code: profile?.student_code ?? null,
    role: isActiveStaff ? perm?.role : null,
    active: isActiveStaff,
    is_active_staff: isActiveStaff,
    is_operations: isOperations,
    assigned_tracks: assignedTracks,
    assigned_sessions: assignedSessions,
    has_attendance_access: hasAttendanceAccess,
    has_stamp_access: hasStampAccess,
    has_staff_access: isOperations || hasAttendanceAccess || hasStampAccess,
    pending_invitations: pendingInvitations,
  };
}

async function syncAttendanceTracksBestEffort(bearerToken: string) {
  const { attendanceApiUrl, attendanceApiKey } = envConfig();
  if (!attendanceApiUrl || !bearerToken) return;
  try {
    const res = await fetch(`${attendanceApiUrl}/api/tracks`, {
      headers: {
        apikey: attendanceApiKey,
        Authorization: `Bearer ${bearerToken}`,
      },
    });
    if (!res.ok) return;
    const data = (await res.json()) as { tracks?: Array<Record<string, unknown>> };
    const tracks = Array.isArray(data?.tracks) ? data.tracks : [];
    for (const t of tracks) {
      const slug = String(t.slug || '').trim().toLowerCase();
      const name = String(t.name || '').trim();
      const id = String(t.id || '').trim();
      if (!SLUG_RE.test(slug) || !name || !UUID_RE.test(id)) continue;
      await dbRequest('track_catalog?on_conflict=slug', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          slug,
          name,
          attendance_track_id: id,
          active: t.enabled !== false,
          updated_at: new Date().toISOString(),
        }),
      }).catch(() => {});
    }
  } catch {
    // Best-effort sync only
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const url = new URL(req.url);
    const pathname = url.pathname
      .replace(/^\/functions\/v1\/hub-auth-api(?=\/|$)/, '')
      .replace(/^\/hub-auth-api(?=\/|$)/, '') || '/';
    const method = req.method.toUpperCase();

    if (!pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'Route not found' }, 404);
    }

    // Public invitation preview (returns non-PII metadata + masked email)
    if (method === 'GET' && pathname === '/api/invitations/preview') {
      const rawToken = String(url.searchParams.get('token') || '').trim();
      if (!rawToken) throw new HttpError(400, 'Missing invitation token');
      const tokenHash = await sha256Hex(rawToken);
      const rows = (await dbRequest(
        `staff_invitations?token_hash=eq.${encodeURIComponent(tokenHash)}&limit=1`,
      )) as Array<Record<string, unknown>>;
      const inv = rows[0];
      if (!inv) {
        return jsonResponse({ valid: false, status: 'not_found', error: 'This invitation link is invalid or does not exist.' }, 404);
      }

      let status = String(inv.status);
      if (status === 'pending' && Date.parse(String(inv.expires_at)) <= Date.now()) {
        status = 'expired';
        await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(String(inv.id))}&status=eq.pending`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'expired' }),
        }).catch(() => {});
      }

      const [tracks, sessions, existingAuthUser] = await Promise.all([
        dbRequest('track_catalog?select=slug,name,attendance_track_id') as Promise<Array<Record<string, unknown>>>,
        dbRequest('sessions?select=id,title,session_date,is_demo,status') as Promise<Array<Record<string, unknown>>>,
        findAuthUserByEmail(String(inv.email)),
      ]);

      const trackMap = new Map(tracks.map((t) => [String(t.slug), t]));
      const sessionMap = new Map(sessions.map((s) => [String(s.id), s]));
      const invTracks = (Array.isArray(inv.track_slugs) ? inv.track_slugs : [])
        .map((s) => trackMap.get(String(s)) || { slug: s, name: s });
      const invSessions = (Array.isArray(inv.session_ids) ? inv.session_ids : [])
        .map((id) => sessionMap.get(String(id)))
        .filter(Boolean);

      return jsonResponse({
        valid: status === 'pending',
        status,
        invitation_id: inv.id,
        masked_email: maskEmail(String(inv.email)),
        display_name: inv.display_name,
        role: inv.role,
        tracks: invTracks,
        sessions: invSessions,
        expires_at: inv.expires_at,
        existing_account: Boolean(existingAuthUser && existingAuthUser.email_confirmed_at),
      });
    }

    // All routes below require a verified Supabase session token
    const { authUser, token: callerToken } = await verifyCaller(req);

    if (method === 'GET' && pathname === '/api/me') {
      const access = await buildAccessSummary(authUser);
      return jsonResponse(access);
    }

    if (method === 'POST' && pathname === '/api/invitations/accept') {
      if (!authUser.email_confirmed_at) {
        throw new HttpError(403, 'Verify your email address before accepting an invitation.');
      }
      const body = await req.json().catch(() => ({}));
      const rawToken = String(body.token || '').trim();
      const invitationId = body.invitationId ? assertUuid(body.invitationId, 'invitation ID') : '';
      if (!rawToken && !invitationId) {
        throw new HttpError(400, 'An invitation token or invitationId is required.');
      }

      const query = rawToken
        ? `staff_invitations?token_hash=eq.${encodeURIComponent(await sha256Hex(rawToken))}&limit=1`
        : `staff_invitations?id=eq.${encodeURIComponent(invitationId)}&limit=1`;
      const rows = (await dbRequest(query)) as Array<Record<string, unknown>>;
      const inv = rows[0];
      if (!inv) throw new HttpError(404, 'Invitation not found.');

      const callerEmail = String(authUser.email || '').trim().toLowerCase();
      if (callerEmail !== String(inv.email || '').trim().toLowerCase()) {
        throw new HttpError(403, 'This invitation was issued to a different email address.', 'forbidden');
      }

      if (inv.status === 'revoked') {
        throw new HttpError(410, 'This invitation was revoked by Operations.');
      }
      if (inv.status === 'accepted') {
        throw new HttpError(409, 'This invitation has already been accepted.');
      }
      if (inv.status === 'expired' || Date.parse(String(inv.expires_at)) <= Date.now()) {
        if (inv.status === 'pending') {
          await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(String(inv.id))}&status=eq.pending`, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'expired' }),
          }).catch(() => {});
        }
        throw new HttpError(410, 'This invitation has expired. Ask Operations to send a new invitation.');
      }

      // Reuse the existing authUser.id (important when an existing student becomes an instructor).
      const existingProfile = await ensureUserProfile(authUser);
      const nextDisplayName = String(existingProfile?.display_name || inv.display_name || callerEmail.split('@')[0]).slice(0, 80);
      await dbRequest(`user_profiles?user_id=eq.${encodeURIComponent(authUser.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          email: callerEmail,
          display_name: nextDisplayName,
          updated_at: new Date().toISOString(),
        }),
      });

      const existingPerms = (await dbRequest(
        `staff_permissions?user_id=eq.${encodeURIComponent(authUser.id)}&limit=1`,
      )) as Array<Record<string, unknown>>;
      const currentPerm = existingPerms[0];
      const keepOps = Boolean(currentPerm && currentPerm.active && !currentPerm.revoked_at && currentPerm.role === 'operations');
      const finalRole = keepOps ? 'operations' : String(inv.role || 'instructor');

      await dbRequest('staff_permissions?on_conflict=user_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          user_id: authUser.id,
          role: finalRole,
          active: true,
          granted_by: inv.invited_by,
          granted_at: new Date().toISOString(),
          revoked_by: null,
          revoked_at: null,
          updated_at: new Date().toISOString(),
        }),
      });

      const trackSlugs = Array.isArray(inv.track_slugs) ? inv.track_slugs.map((s) => String(s)) : [];
      for (const slug of trackSlugs) {
        const activeAssign = (await dbRequest(
          `track_assignments?user_id=eq.${encodeURIComponent(authUser.id)}&track_slug=eq.${encodeURIComponent(slug)}&revoked_at=is.null&limit=1`,
        )) as Array<Record<string, unknown>>;
        if (!activeAssign[0]) {
          await dbRequest('track_assignments', {
            method: 'POST',
            body: JSON.stringify({
              user_id: authUser.id,
              track_slug: slug,
              assigned_by: inv.invited_by,
              assigned_at: new Date().toISOString(),
            }),
          });
        }
      }

      const sessionIds = Array.isArray(inv.session_ids) ? inv.session_ids.map((s) => String(s)) : [];
      for (const sessionId of sessionIds) {
        if (!UUID_RE.test(sessionId)) continue;
        await dbRequest('session_instructors?on_conflict=session_id,staff_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates' },
          body: JSON.stringify({
            session_id: sessionId,
            staff_id: authUser.id,
            assigned_by: inv.invited_by,
            assigned_at: new Date().toISOString(),
          }),
        }).catch(() => {});

        const activeHist = (await dbRequest(
          `session_assignment_history?session_id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(authUser.id)}&revoked_at=is.null&limit=1`,
        )) as Array<Record<string, unknown>>;
        if (!activeHist[0]) {
          await dbRequest('session_assignment_history', {
            method: 'POST',
            body: JSON.stringify({
              session_id: sessionId,
              user_id: authUser.id,
              assigned_by: inv.invited_by,
              assigned_at: new Date().toISOString(),
            }),
          }).catch(() => {});
        }
      }

      await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(String(inv.id))}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'accepted',
          accepted_by: authUser.id,
          accepted_at: new Date().toISOString(),
        }),
      });

      await writeAudit(authUser.id, 'invitation.accept', {
        invitation_id: inv.id,
        role: finalRole,
        track_slugs: trackSlugs,
        session_ids: sessionIds,
      });

      const access = await buildAccessSummary(authUser);
      return jsonResponse({ accepted: true, access });
    }

    // Operations-only endpoints below
    await requireOperations(authUser.id);

    if (method === 'GET' && pathname === '/api/ops/overview') {
      await syncAttendanceTracksBestEffort(callerToken);

      const [tracks, sessions, profiles, perms, trackAssigns, sessionHist, invitations, audit] = await Promise.all([
        dbRequest('track_catalog?order=name.asc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('sessions?order=session_date.desc,title.asc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('user_profiles?order=display_name.asc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('staff_permissions') as Promise<Array<Record<string, unknown>>>,
        dbRequest('track_assignments?order=assigned_at.desc') as Promise<Array<Record<string, unknown>>>,
        dbRequest('session_assignment_history?order=assigned_at.desc') as Promise<Array<Record<string, unknown>>>,
        dbRequest(
          'staff_invitations?order=invited_at.desc&select=id,email,display_name,role,track_slugs,session_ids,status,expires_at,invited_by,invited_at,accepted_by,accepted_at,revoked_by,revoked_at',
        ) as Promise<Array<Record<string, unknown>>>,
        dbRequest('audit_log?order=created_at.desc,id.desc&limit=50') as Promise<Array<Record<string, unknown>>>,
      ]);

      const nameById = new Map(profiles.map((p) => [String(p.user_id), String(p.display_name)]));
      const trackNameBySlug = new Map(tracks.map((t) => [String(t.slug), String(t.name)]));
      const sessionTitleById = new Map(sessions.map((s) => [String(s.id), String(s.title)]));
      const permById = new Map(perms.map((p) => [String(p.user_id), p]));

      const nowMs = Date.now();
      const normalizedInvites = [];
      for (const inv of invitations) {
        let status = String(inv.status);
        if (status === 'pending' && Date.parse(String(inv.expires_at)) <= nowMs) {
          status = 'expired';
          await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(String(inv.id))}&status=eq.pending`, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'expired' }),
          }).catch(() => {});
        }
        normalizedInvites.push({
          ...inv,
          status,
          invited_by_name: nameById.get(String(inv.invited_by)) || null,
          revoked_by_name: inv.revoked_by ? nameById.get(String(inv.revoked_by)) || null : null,
          accepted_by_name: inv.accepted_by ? nameById.get(String(inv.accepted_by)) || null : null,
        });
      }

      const instructors = profiles
        .filter((p) => permById.has(String(p.user_id)))
        .map((p) => {
          const uid = String(p.user_id);
          const perm = permById.get(uid)!;
          const active = Boolean(perm.active && !perm.revoked_at);
          const myTracks = trackAssigns.filter((a) => String(a.user_id) === uid);
          const mySessions = sessionHist.filter((a) => String(a.user_id) === uid);
          return {
            user_id: uid,
            email: p.email,
            display_name: p.display_name,
            student_code: p.student_code ?? null,
            role: perm.role,
            active,
            granted_by: perm.granted_by ?? null,
            granted_by_name: perm.granted_by ? nameById.get(String(perm.granted_by)) || null : null,
            granted_at: perm.granted_at ?? null,
            revoked_by: perm.revoked_by ?? null,
            revoked_by_name: perm.revoked_by ? nameById.get(String(perm.revoked_by)) || null : null,
            revoked_at: perm.revoked_at ?? null,
            active_tracks: myTracks
              .filter((a) => !a.revoked_at)
              .map((a) => ({
                slug: a.track_slug,
                name: trackNameBySlug.get(String(a.track_slug)) || a.track_slug,
                assigned_at: a.assigned_at,
                assigned_by_name: a.assigned_by ? nameById.get(String(a.assigned_by)) || null : null,
              })),
            revoked_tracks: myTracks
              .filter((a) => Boolean(a.revoked_at))
              .map((a) => ({
                slug: a.track_slug,
                name: trackNameBySlug.get(String(a.track_slug)) || a.track_slug,
                assigned_at: a.assigned_at,
                revoked_at: a.revoked_at,
                revoked_by_name: a.revoked_by ? nameById.get(String(a.revoked_by)) || null : null,
              })),
            active_sessions: mySessions
              .filter((a) => !a.revoked_at)
              .map((a) => ({
                session_id: a.session_id,
                title: sessionTitleById.get(String(a.session_id)) || a.session_id,
                assigned_at: a.assigned_at,
                assigned_by_name: a.assigned_by ? nameById.get(String(a.assigned_by)) || null : null,
              })),
            revoked_sessions: mySessions
              .filter((a) => Boolean(a.revoked_at))
              .map((a) => ({
                session_id: a.session_id,
                title: sessionTitleById.get(String(a.session_id)) || a.session_id,
                assigned_at: a.assigned_at,
                revoked_at: a.revoked_at,
                revoked_by_name: a.revoked_by ? nameById.get(String(a.revoked_by)) || null : null,
              })),
          };
        })
        .sort((a, b) => Number(b.active) - Number(a.active) || String(a.display_name).localeCompare(String(b.display_name)));

      return jsonResponse({
        tracks,
        sessions,
        instructors,
        invitations: normalizedInvites,
        audit: audit.map((entry) => ({
          ...entry,
          actor_name: entry.actor ? nameById.get(String(entry.actor)) || null : null,
        })),
      });
    }

    if (method === 'POST' && pathname === '/api/ops/tracks') {
      const body = await req.json().catch(() => ({}));
      const slug = String(body.slug || '').trim().toLowerCase();
      const name = String(body.name || '').trim();
      const attendanceTrackId = body.attendanceTrackId ? assertUuid(body.attendanceTrackId, 'attendanceTrackId') : null;
      if (!SLUG_RE.test(slug)) throw new HttpError(400, 'Invalid track slug');
      if (!name || name.length > 80) throw new HttpError(400, 'Track name must be 1-80 characters');
      const res = (await dbRequest('track_catalog?on_conflict=slug', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({
          slug,
          name,
          attendance_track_id: attendanceTrackId,
          active: body.active !== false,
          updated_at: new Date().toISOString(),
        }),
      })) as Array<Record<string, unknown>>;
      return jsonResponse({ track: res[0] });
    }

    if (method === 'POST' && pathname === '/api/ops/invitations') {
      const body = await req.json().catch(() => ({}));
      const email = String(body.email || '').trim().toLowerCase();
      const displayName = String(body.displayName || '').trim();
      const role = String(body.role || 'instructor').trim();
      const trackSlugs = Array.isArray(body.trackSlugs)
        ? [...new Set(body.trackSlugs.map((s: unknown) => String(s).trim().toLowerCase()).filter(Boolean))]
        : [];
      const sessionIds = Array.isArray(body.sessionIds)
        ? [...new Set(body.sessionIds.map((s: unknown) => String(s).trim()).filter(Boolean))]
        : [];
      const expiresInHours = Math.max(1, Math.min(720, Number(body.expiresInHours || 72)));
      const sendEmail = body.sendEmail !== false;

      if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
      if (!displayName || displayName.length > 80) throw new HttpError(400, 'Enter a display name (1–80 characters).');
      if (role !== 'instructor' && role !== 'operations') throw new HttpError(400, 'Role must be instructor or operations.');

      const [catalogTracks, openSessions] = await Promise.all([
        dbRequest('track_catalog?active=eq.true&select=slug') as Promise<Array<{ slug: string }>>,
        dbRequest('sessions?select=id') as Promise<Array<{ id: string }>>,
      ]);
      const validSlugs = new Set(catalogTracks.map((t) => t.slug));
      for (const slug of trackSlugs) {
        if (!validSlugs.has(slug)) throw new HttpError(400, `Unknown track "${slug}".`);
      }
      const validSessions = new Set(openSessions.map((s) => s.id));
      for (const sid of sessionIds) {
        assertUuid(sid, 'session ID');
        if (!validSessions.has(sid)) throw new HttpError(400, `Unknown session "${sid}".`);
      }

      // Supersede any existing pending invitations for this email cleanly.
      const prevPending = (await dbRequest(
        `staff_invitations?email=eq.${encodeURIComponent(email)}&status=eq.pending&select=id`,
      )) as Array<{ id: string }>;
      if (prevPending.length > 0) {
        await dbRequest(`staff_invitations?email=eq.${encodeURIComponent(email)}&status=eq.pending`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'revoked',
            revoked_by: authUser.id,
            revoked_at: new Date().toISOString(),
          }),
        });
        await writeAudit(authUser.id, 'invitation.superseded', { email, count: prevPending.length });
      }

      const rawToken = randomToken();
      const tokenHash = await sha256Hex(rawToken);
      const expiresAt = new Date(Date.now() + expiresInHours * 3600_000).toISOString();

      const inserted = (await dbRequest('staff_invitations', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          token_hash: tokenHash,
          email,
          display_name: displayName,
          role,
          track_slugs: trackSlugs,
          session_ids: sessionIds,
          status: 'pending',
          expires_at: expiresAt,
          invited_by: authUser.id,
        }),
      })) as Array<Record<string, unknown>>;
      const invitation = inserted[0];
      delete invitation.token_hash;

      const { hubUrl } = envConfig();
      const hubInviteUrl = `${hubUrl}?invite=${encodeURIComponent(rawToken)}`;
      const existingAuthUser = await findAuthUserByEmail(email);
      const isExistingVerified = Boolean(existingAuthUser && existingAuthUser.email_confirmed_at);

      let deliveryMethod = 'existing_account_link';
      let actionLink: string | null = null;
      let emailDispatched = false;

      if (!isExistingVerified) {
        if (sendEmail) {
          const invRes = await authAdminRequest(`/auth/v1/invite?redirect_to=${encodeURIComponent(hubInviteUrl)}`, {
            method: 'POST',
            body: JSON.stringify({
              email,
              data: { display_name: displayName },
            }),
          });
          if (invRes.ok) {
            emailDispatched = true;
            deliveryMethod = 'supabase_invite_email';
          }
        }
        if (!emailDispatched) {
          const genType = existingAuthUser ? 'magiclink' : 'invite';
          const genRes = await authAdminRequest('/auth/v1/admin/generate_link', {
            method: 'POST',
            body: JSON.stringify({
              type: genType,
              email,
              ...(genType === 'invite' ? { data: { display_name: displayName } } : {}),
              redirect_to: hubInviteUrl,
            }),
          });
          if (genRes.ok) {
            const d = genRes.data as Record<string, unknown> | null;
            actionLink = String(d?.action_link || (d?.properties as Record<string, unknown> | undefined)?.action_link || '') || null;
            deliveryMethod = 'generated_invite_link';
          } else {
            deliveryMethod = 'hub_link_only';
          }
        }
      }

      await writeAudit(authUser.id, 'invitation.create', {
        invitation_id: invitation.id,
        email,
        role,
        track_slugs: trackSlugs,
        session_ids: sessionIds,
        existing_verified_user: isExistingVerified,
        delivery_method: deliveryMethod,
      });

      return jsonResponse({
        invitation,
        inviteUrl: hubInviteUrl,
        actionLink,
        existingUser: isExistingVerified,
        emailDispatched,
        deliveryMethod,
      }, 201);
    }

    let match = pathname.match(/^\/api\/ops\/invitations\/([^/]+)\/revoke$/);
    if (method === 'POST' && match) {
      const invId = assertUuid(match[1], 'invitation ID');
      const rows = (await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(invId)}&limit=1`)) as Array<Record<string, unknown>>;
      const inv = rows[0];
      if (!inv) throw new HttpError(404, 'Invitation not found.');
      if (inv.status !== 'pending') {
        throw new HttpError(409, `Cannot revoke invitation in "${inv.status}" status.`);
      }
      await dbRequest(`staff_invitations?id=eq.${encodeURIComponent(invId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'revoked',
          revoked_by: authUser.id,
          revoked_at: new Date().toISOString(),
        }),
      });
      await writeAudit(authUser.id, 'invitation.revoke', { invitation_id: invId, email: inv.email });
      return jsonResponse({ ok: true, id: invId, status: 'revoked' });
    }

    match = pathname.match(/^\/api\/ops\/staff\/([^/]+)\/tracks$/);
    if (method === 'POST' && match) {
      const targetUserId = assertUuid(match[1], 'staff user ID');
      const body = await req.json().catch(() => ({}));
      const trackSlug = String(body.trackSlug || '').trim().toLowerCase();
      const assigned = Boolean(body.assigned);
      if (!SLUG_RE.test(trackSlug)) throw new HttpError(400, 'Invalid trackSlug');

      const [trackRows, permRows] = await Promise.all([
        dbRequest(`track_catalog?slug=eq.${encodeURIComponent(trackSlug)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
        dbRequest(`staff_permissions?user_id=eq.${encodeURIComponent(targetUserId)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
      ]);
      if (!trackRows[0]) throw new HttpError(404, 'Track not found.');
      if (!permRows[0]) throw new HttpError(404, 'Staff member not found.');

      if (assigned) {
        if (!permRows[0].active || permRows[0].revoked_at) {
          throw new HttpError(409, 'Restore staff access before assigning tracks.');
        }
        const existingActive = (await dbRequest(
          `track_assignments?user_id=eq.${encodeURIComponent(targetUserId)}&track_slug=eq.${encodeURIComponent(trackSlug)}&revoked_at=is.null&limit=1`,
        )) as Array<Record<string, unknown>>;
        if (!existingActive[0]) {
          await dbRequest('track_assignments', {
            method: 'POST',
            body: JSON.stringify({
              user_id: targetUserId,
              track_slug: trackSlug,
              assigned_by: authUser.id,
              assigned_at: new Date().toISOString(),
            }),
          });
        }
      } else {
        await dbRequest(
          `track_assignments?user_id=eq.${encodeURIComponent(targetUserId)}&track_slug=eq.${encodeURIComponent(trackSlug)}&revoked_at=is.null`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              revoked_by: authUser.id,
              revoked_at: new Date().toISOString(),
            }),
          },
        );
      }

      await writeAudit(authUser.id, assigned ? 'track.assign' : 'track.unassign', {
        user_id: targetUserId,
        track_slug: trackSlug,
      });
      return jsonResponse({ ok: true, user_id: targetUserId, track_slug: trackSlug, assigned });
    }

    match = pathname.match(/^\/api\/ops\/staff\/([^/]+)\/sessions$/);
    if (method === 'POST' && match) {
      const targetUserId = assertUuid(match[1], 'staff user ID');
      const body = await req.json().catch(() => ({}));
      const sessionId = assertUuid(body.sessionId, 'session ID');
      const assigned = Boolean(body.assigned);

      const [sessionRows, permRows] = await Promise.all([
        dbRequest(`sessions?id=eq.${encodeURIComponent(sessionId)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
        dbRequest(`staff_permissions?user_id=eq.${encodeURIComponent(targetUserId)}&limit=1`) as Promise<Array<Record<string, unknown>>>,
      ]);
      if (!sessionRows[0]) throw new HttpError(404, 'Session not found.');
      if (!permRows[0]) throw new HttpError(404, 'Staff member not found.');

      if (assigned) {
        if (!permRows[0].active || permRows[0].revoked_at) {
          throw new HttpError(409, 'Restore staff access before assigning sessions.');
        }
        await dbRequest('session_instructors?on_conflict=session_id,staff_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates' },
          body: JSON.stringify({
            session_id: sessionId,
            staff_id: targetUserId,
            assigned_by: authUser.id,
            assigned_at: new Date().toISOString(),
          }),
        });
        const activeHist = (await dbRequest(
          `session_assignment_history?session_id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(targetUserId)}&revoked_at=is.null&limit=1`,
        )) as Array<Record<string, unknown>>;
        if (!activeHist[0]) {
          await dbRequest('session_assignment_history', {
            method: 'POST',
            body: JSON.stringify({
              session_id: sessionId,
              user_id: targetUserId,
              assigned_by: authUser.id,
              assigned_at: new Date().toISOString(),
            }),
          });
        }
      } else {
        await dbRequest(
          `session_instructors?session_id=eq.${encodeURIComponent(sessionId)}&staff_id=eq.${encodeURIComponent(targetUserId)}`,
          { method: 'DELETE' },
        );
        await dbRequest(
          `session_assignment_history?session_id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(targetUserId)}&revoked_at=is.null`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              revoked_by: authUser.id,
              revoked_at: new Date().toISOString(),
            }),
          },
        );
      }

      await writeAudit(authUser.id, assigned ? 'session.assign' : 'session.unassign', {
        session_id: sessionId,
        staff_id: targetUserId,
      });
      return jsonResponse({ ok: true, user_id: targetUserId, session_id: sessionId, assigned });
    }

    match = pathname.match(/^\/api\/ops\/staff\/([^/]+)\/revoke$/);
    if (method === 'POST' && match) {
      const targetUserId = assertUuid(match[1], 'staff user ID');
      if (targetUserId === authUser.id) {
        throw new HttpError(403, 'You cannot revoke your own Operations access.', 'forbidden');
      }
      const nowIso = new Date().toISOString();
      await Promise.all([
        dbRequest(`staff_permissions?user_id=eq.${encodeURIComponent(targetUserId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            active: false,
            revoked_by: authUser.id,
            revoked_at: nowIso,
            updated_at: nowIso,
          }),
        }),
        dbRequest(`track_assignments?user_id=eq.${encodeURIComponent(targetUserId)}&revoked_at=is.null`, {
          method: 'PATCH',
          body: JSON.stringify({
            revoked_by: authUser.id,
            revoked_at: nowIso,
          }),
        }),
        dbRequest(`session_instructors?staff_id=eq.${encodeURIComponent(targetUserId)}`, {
          method: 'DELETE',
        }),
        dbRequest(`session_assignment_history?user_id=eq.${encodeURIComponent(targetUserId)}&revoked_at=is.null`, {
          method: 'PATCH',
          body: JSON.stringify({
            revoked_by: authUser.id,
            revoked_at: nowIso,
          }),
        }),
      ]);

      await writeAudit(authUser.id, 'staff.revoke', { user_id: targetUserId });
      return jsonResponse({ ok: true, user_id: targetUserId, active: false });
    }

    match = pathname.match(/^\/api\/ops\/staff\/([^/]+)\/restore$/);
    if (method === 'POST' && match) {
      const targetUserId = assertUuid(match[1], 'staff user ID');
      const body = await req.json().catch(() => ({}));
      const role = body.role === 'operations' || body.role === 'instructor' ? body.role : undefined;
      const nowIso = new Date().toISOString();

      await dbRequest(`staff_permissions?user_id=eq.${encodeURIComponent(targetUserId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...(role ? { role } : {}),
          active: true,
          granted_by: authUser.id,
          granted_at: nowIso,
          revoked_by: null,
          revoked_at: null,
          updated_at: nowIso,
        }),
      });

      await writeAudit(authUser.id, 'staff.restore', { user_id: targetUserId, ...(role ? { role } : {}) });
      return jsonResponse({ ok: true, user_id: targetUserId, active: true });
    }

    return jsonResponse({ error: 'Route not found' }, 404);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.statusCode);
    }
    const msg = err instanceof Error ? err.message : 'Internal server error';
    return jsonResponse({ error: msg }, 500);
  }
});
