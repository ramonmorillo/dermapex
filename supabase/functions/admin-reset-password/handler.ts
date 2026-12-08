// Lógica de la Edge Function admin-reset-password, separada de index.ts para poder probarla sin red y
// sin producción (las dependencias —cliente de Supabase, reloj de entorno, generador— se inyectan).
// Ver index.ts para el modelo de seguridad completo.
import { generateTemporaryPassword } from './passwordGenerator.ts';

export type AuthUser = {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  deleted_at?: string | null;
  banned_until?: string | null;
};

/** Subconjunto del cliente de Supabase que usa la función (permite sustituirlo en las pruebas). */
export interface AdminClientLike {
  auth: {
    getUser(token: string): Promise<{ data: { user: AuthUser | null }; error: unknown }>;
    admin: {
      getUserById(id: string): Promise<{ data: { user: AuthUser | null } | null }>;
      updateUserById(id: string, attributes: { password: string }): Promise<{ error: unknown }>;
    };
  };
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data?: unknown; error?: { code?: string } | null }>;
}

export type HandlerDeps = {
  supabaseUrl: string | undefined;
  serviceKey: string | undefined;
  createAdminClient: (url: string, serviceKey: string) => AdminClientLike;
  generatePassword?: () => string;
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      // La respuesta puede contener una contraseña temporal: nunca debe cachearse.
      'Cache-Control': 'no-store',
    },
  });
}

export function isBanned(bannedUntil: string | null | undefined): boolean {
  return Boolean(bannedUntil) && new Date(bannedUntil as string).getTime() > Date.now();
}

/** Cuenta que Auth no considera utilizable: sin correo confirmado, borrada o suspendida. */
function isUnusableTarget(u: AuthUser | null | undefined): boolean {
  return !u || !u.email || !u.email_confirmed_at || Boolean(u.deleted_at) || isBanned(u.banned_until);
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (request.method !== 'POST') return json(405, { error: 'Método no permitido' });

  try {
    return await process(request, deps);
  } catch (error) {
    // Nunca se vuelca el mensaje ni la pila (podrían arrastrar datos de la petición): solo el tipo.
    console.error('admin-reset-password: error inesperado', error instanceof Error ? error.name : typeof error);
    return json(500, { error: 'Error interno.' });
  }
}

async function process(request: Request, deps: HandlerDeps): Promise<Response> {
  if (!deps.supabaseUrl || !deps.serviceKey) return json(500, { error: 'Función no configurada.' });

  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return json(401, { error: 'Sesión no válida.' });

  const admin = deps.createAdminClient(deps.supabaseUrl, deps.serviceKey);

  // Identidad real del solicitante: el JWT se valida contra Auth, no solo se decodifica.
  const { data: caller, error: callerError } = await admin.auth.getUser(token);
  if (callerError || !caller.user) return json(401, { error: 'Sesión no válida.' });
  // Un JWT sigue siendo válido hasta caducar aunque la cuenta se suspenda o borre en Auth: se comprueba aquí
  // (la autorización de negocio —coordinación activa— la decide después la base de datos).
  if (caller.user.deleted_at || isBanned(caller.user.banned_until)) return json(401, { error: 'Sesión no válida.' });
  const actorId = caller.user.id;

  let body: { action?: unknown; user_id?: unknown };
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'Petición no válida.' });
  }
  if (typeof body !== 'object' || body === null) return json(400, { error: 'Petición no válida.' });

  // ── Listado de investigadores restablecibles ──
  if (body.action === 'list') {
    const { data, error } = await admin.rpc('admin_pwreset_candidates', { p_actor: actorId });
    if (error) return json(error.code === '42501' ? 403 : 500, { error: error.code === '42501' ? 'No autorizado.' : 'No se pudo obtener el listado.' });

    const rows = (data ?? []) as Array<{ id: string; full_name: string | null; must_change_password: boolean; center_codes: string[] }>;
    const users = await Promise.all(
      rows.map(async (row) => {
        const { data: authUser } = await admin.auth.admin.getUserById(row.id);
        const u = authUser?.user;
        return {
          id: row.id,
          full_name: row.full_name,
          email: u?.email ?? null,
          center_codes: row.center_codes,
          must_change_password: row.must_change_password,
          // Sin correo confirmado, o suspendida/borrada, la cuenta no es restablecible.
          eligible: !isUnusableTarget(u),
        };
      }),
    );
    return json(200, { users });
  }

  // ── Restablecimiento ──
  if (body.action === 'reset') {
    const targetId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!UUID_RE.test(targetId)) return json(400, { error: 'Identificador de usuario no válido.' });

    // 1) Autorización (incluido el ámbito entre aplicaciones) + cambio obligatorio + registro de inicio, en la BD.
    const begin = await admin.rpc('admin_pwreset_begin', { p_actor: actorId, p_target: targetId });
    if (begin.error) {
      if (begin.error.code === '42501') return json(403, { error: 'No autorizado.' });
      if (begin.error.code === '54000') return json(429, { error: 'Demasiados restablecimientos en la última hora.' });
      return json(500, { error: 'No se pudo iniciar el restablecimiento.' });
    }

    const { data: target } = await admin.auth.admin.getUserById(targetId);
    const u = target?.user;
    if (!u || isUnusableTarget(u)) {
      await admin.rpc('admin_pwreset_complete', { p_actor: actorId, p_target: targetId, p_ok: false });
      return json(409, { error: 'La cuenta no está confirmada o está suspendida.' });
    }

    // 2) Contraseña temporal y cambio en Auth (mismo UUID; no se toca nada más de la cuenta).
    const temporaryPassword = (deps.generatePassword ?? generateTemporaryPassword)();
    const { error: updateError } = await admin.auth.admin.updateUserById(targetId, { password: temporaryPassword });
    if (updateError) {
      await admin.rpc('admin_pwreset_complete', { p_actor: actorId, p_target: targetId, p_ok: false });
      return json(500, { error: 'No se pudo cambiar la contraseña.' });
    }

    // 3) Registro del resultado y cierre de sesiones previas.
    const complete = await admin.rpc('admin_pwreset_complete', { p_actor: actorId, p_target: targetId, p_ok: true });
    if (complete.error) {
      // La contraseña YA se cambió y el cambio obligatorio ya estaba marcado: se entrega igualmente.
      console.error('admin-reset-password: no se pudo registrar el cierre', complete.error.code);
    }

    return json(200, { email: u.email, temporary_password: temporaryPassword });
  }

  return json(400, { error: 'Acción no válida.' });
}
