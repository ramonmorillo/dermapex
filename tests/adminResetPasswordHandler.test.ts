import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type AdminClientLike,
  type AuthUser,
  handleRequest,
} from '../supabase/functions/admin-reset-password/handler';

// Pruebas NEGATIVAS de la capa HTTP de admin-reset-password con dependencias inyectadas: sin red, sin
// Supabase, sin producción. La autorización de negocio (coordinación, ámbito entre aplicaciones, centros,
// usuarios desactivados) vive en la base de datos y se prueba en db-tests/96_* y 97_*; aquí se comprueba
// que la función (a) nunca actúa sin identidad verificada, (b) no cambia nada si la BD deniega,
// (c) usa solo la identidad del JWT y (d) la contraseña no sale por logs, errores ni parámetros RPC.

const MARKER = 'Zq7#MARCADOR-xK9!';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

type RpcReply = { data?: unknown; error?: { code?: string } | null };

type World = {
  caller: AuthUser | null;
  callerError?: boolean;
  users: Record<string, AuthUser>;
  rpc: Record<string, RpcReply>;
  updateError?: boolean;
};

function confirmed(id: string, extra: Partial<AuthUser> = {}): AuthUser {
  return { id, email: `${id.slice(0, 4)}@test.invalid`, email_confirmed_at: PAST, ...extra };
}

function build(world: World) {
  const calls = {
    getUser: [] as string[],
    getUserById: [] as string[],
    updateUserById: [] as Array<{ id: string; attrs: unknown }>,
    rpc: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  };
  const client: AdminClientLike = {
    auth: {
      getUser: async (token) => {
        calls.getUser.push(token);
        return world.callerError || !world.caller ? { data: { user: null }, error: { message: 'invalid' } } : { data: { user: world.caller }, error: null };
      },
      admin: {
        getUserById: async (id) => {
          calls.getUserById.push(id);
          return { data: { user: world.users[id] ?? null } };
        },
        updateUserById: async (id, attrs) => {
          calls.updateUserById.push({ id, attrs });
          return { error: world.updateError ? { message: 'boom' } : null };
        },
      },
    },
    rpc: (fn, args) => {
      calls.rpc.push({ fn, args });
      return Promise.resolve(world.rpc[fn] ?? { data: null, error: null });
    },
  };
  const deps = {
    supabaseUrl: 'http://localhost:0',
    serviceKey: 'service-key-sintetica',
    createAdminClient: () => client,
    generatePassword: () => MARKER,
  };
  return { calls, deps };
}

function request(body: unknown, init: { token?: string | null; method?: string; raw?: string } = {}): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.token !== null) headers.Authorization = `Bearer ${init.token ?? 'jwt-sintetico'}`;
  return new Request('http://localhost/functions/v1/admin-reset-password', {
    method: init.method ?? 'POST',
    headers,
    body: init.method === 'GET' ? undefined : (init.raw ?? JSON.stringify(body)),
  });
}

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

const okWorld = (): World => ({ caller: confirmed(ACTOR), users: { [TARGET]: confirmed(TARGET) }, rpc: {} });

/** Invariantes que deben cumplirse en TODA respuesta que no sea la entrega legítima de la contraseña. */
async function expectNoLeak(res: Response, calls: ReturnType<typeof build>['calls']) {
  expect(await res.clone().text()).not.toContain(MARKER);
  expect(logged.join('\n')).not.toContain(MARKER);
  expect(JSON.stringify(calls.rpc)).not.toContain(MARKER);
}

describe('admin-reset-password · identidad y petición', () => {
  it('OPTIONS responde sin tocar Auth; otros métodos se rechazan (405)', async () => {
    const w = build(okWorld());
    expect((await handleRequest(request({}, { method: 'OPTIONS' }), w.deps)).status).toBe(200);
    expect((await handleRequest(request({}, { method: 'GET' }), w.deps)).status).toBe(405);
    expect(w.calls.getUser).toHaveLength(0);
  });

  it('sin cabecera Authorization → 401 y ninguna llamada a Auth ni a la BD', async () => {
    const w = build(okWorld());
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }, { token: null }), w.deps);
    expect(res.status).toBe(401);
    expect(w.calls.getUser).toHaveLength(0);
    expect(w.calls.rpc).toHaveLength(0);
  });

  it('esquema distinto de Bearer → 401', async () => {
    const w = build(okWorld());
    const req = new Request('http://localhost/x', { method: 'POST', headers: { Authorization: 'Basic abc' }, body: '{}' });
    expect((await handleRequest(req, w.deps)).status).toBe(401);
    expect(w.calls.rpc).toHaveLength(0);
  });

  it('JWT que Auth no reconoce (p. ej. la clave anon, expirado o manipulado) → 401 sin efectos', async () => {
    const w = build({ ...okWorld(), callerError: true });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(401);
    expect(w.calls.rpc).toHaveLength(0);
    expect(w.calls.updateUserById).toHaveLength(0);
  });

  it('solicitante suspendido en Auth (JWT aún vigente) → 401 sin efectos', async () => {
    const w = build({ ...okWorld(), caller: confirmed(ACTOR, { banned_until: FUTURE }) });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(401);
    expect(w.calls.rpc).toHaveLength(0);
    expect(w.calls.updateUserById).toHaveLength(0);
  });

  it('solicitante borrado en Auth → 401; una suspensión ya vencida NO bloquea', async () => {
    const deleted = build({ ...okWorld(), caller: confirmed(ACTOR, { deleted_at: PAST }) });
    expect((await handleRequest(request({ action: 'list' }), deleted.deps)).status).toBe(401);
    expect(deleted.calls.rpc).toHaveLength(0);

    const expired = build({ ...okWorld(), caller: confirmed(ACTOR, { banned_until: PAST }), rpc: { admin_pwreset_candidates: { data: [] } } });
    expect((await handleRequest(request({ action: 'list' }), expired.deps)).status).toBe(200);
  });

  it('función sin configurar (falta la clave de servicio) → 500 sin llamar a nada', async () => {
    const w = build(okWorld());
    const res = await handleRequest(request({ action: 'list' }), { ...w.deps, serviceKey: undefined });
    expect(res.status).toBe(500);
    expect(w.calls.getUser).toHaveLength(0);
  });

  it('cuerpo no JSON, nulo o acción desconocida → 400 y la BD no se toca', async () => {
    for (const init of [{ raw: '{no-json' }, { raw: 'null' }, { raw: '"texto"' }]) {
      const w = build(okWorld());
      const res = await handleRequest(request(undefined, init), w.deps);
      expect(res.status).toBe(400);
      expect(w.calls.rpc).toHaveLength(0);
    }
    const w = build(okWorld());
    expect((await handleRequest(request({ action: 'delete', user_id: TARGET }), w.deps)).status).toBe(400);
    expect(w.calls.rpc).toHaveLength(0);
    expect(w.calls.updateUserById).toHaveLength(0);
  });

  it('user_id no UUID (inyección, vacío, tipo erróneo) → 400 antes de cualquier operación', async () => {
    for (const bad of ['', 'abc', `${TARGET}'; drop table profiles;--`, `${TARGET} `, 42, null, { id: TARGET }, [TARGET]]) {
      const w = build(okWorld());
      const res = await handleRequest(request({ action: 'reset', user_id: bad }), w.deps);
      expect(res.status).toBe(400);
      expect(w.calls.rpc).toHaveLength(0);
      expect(w.calls.updateUserById).toHaveLength(0);
    }
  });

  it('la identidad del solicitante sale SOLO del JWT: campos actor/p_actor del cuerpo se ignoran', async () => {
    const w = build({ ...okWorld(), rpc: { admin_pwreset_begin: { data: null } } });
    await handleRequest(request({ action: 'reset', user_id: TARGET, actor: OTHER, p_actor: OTHER, actor_id: OTHER, role: 'coordinator' }), w.deps);
    const used = w.calls.rpc.map((c) => c.args.p_actor);
    expect(used.length).toBeGreaterThan(0);
    expect(new Set(used)).toEqual(new Set([ACTOR]));
    expect(JSON.stringify(w.calls.rpc)).not.toContain(OTHER);
  });
});

describe('admin-reset-password · denegación de la BD (rol, ámbito entre aplicaciones, desactivados, centros)', () => {
  it('begin deniega (42501) → 403, SIN cambiar la contraseña, sin consultar Auth del destino ni cerrar sesiones', async () => {
    const w = build({ ...okWorld(), rpc: { admin_pwreset_begin: { error: { code: '42501' } } } });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(403);
    expect(w.calls.updateUserById).toHaveLength(0);
    expect(w.calls.getUserById).toHaveLength(0);
    expect(w.calls.rpc.map((c) => c.fn)).toEqual(['admin_pwreset_begin']);
    await expectNoLeak(res, w.calls);
  });

  it('límite de frecuencia (54000) → 429 sin cambios; error desconocido de BD → 500 sin cambios ni detalle', async () => {
    const limited = build({ ...okWorld(), rpc: { admin_pwreset_begin: { error: { code: '54000' } } } });
    expect((await handleRequest(request({ action: 'reset', user_id: TARGET }), limited.deps)).status).toBe(429);
    expect(limited.calls.updateUserById).toHaveLength(0);

    const broken = build({ ...okWorld(), rpc: { admin_pwreset_begin: { error: { code: 'XX000' } } } });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), broken.deps);
    expect(res.status).toBe(500);
    expect(broken.calls.updateUserById).toHaveLength(0);
    expect(await res.text()).not.toMatch(/XX000/);
  });

  it('listado denegado (solicitante sin coordinación, sin acceso, inactivo…) → 403 y no consulta Auth (sin fuga de correos)', async () => {
    const w = build({ ...okWorld(), rpc: { admin_pwreset_candidates: { error: { code: '42501' } } } });
    const res = await handleRequest(request({ action: 'list' }), w.deps);
    expect(res.status).toBe(403);
    expect(w.calls.getUserById).toHaveLength(0);
    expect(await res.text()).not.toContain('@');
  });

  it('listado: solo devuelve lo que la BD autoriza y marca no elegibles las cuentas suspendidas o sin confirmar', async () => {
    const A = '44444444-4444-4444-8444-444444444444';
    const B = '55555555-5555-4555-8555-555555555555';
    const C = '66666666-6666-4666-8666-666666666666';
    const w = build({
      ...okWorld(),
      users: {
        [A]: confirmed(A),
        [B]: confirmed(B, { banned_until: FUTURE }),
        [C]: { id: C, email: 'c@test.invalid', email_confirmed_at: null },
      },
      rpc: {
        admin_pwreset_candidates: {
          data: [A, B, C].map((id) => ({ id, full_name: id, must_change_password: false, center_codes: [] })),
        },
      },
    });
    const body = (await (await handleRequest(request({ action: 'list' }), w.deps)).json()) as { users: Array<{ id: string; eligible: boolean }> };
    expect(body.users.map((u) => [u.id, u.eligible])).toEqual([[A, true], [B, false], [C, false]]);
    expect(w.calls.getUserById.sort()).toEqual([A, B, C].sort());
  });
});

describe('admin-reset-password · usuarios desactivados en Auth y fallos intermedios', () => {
  it.each([
    ['suspendido', { banned_until: FUTURE }],
    ['borrado', { deleted_at: PAST }],
    ['sin correo confirmado', { email_confirmed_at: null }],
    ['sin correo', { email: null }],
  ])('destino %s: no se cambia la contraseña, el cierre se registra como fallido y la respuesta es 409', async (_label, patch) => {
    const w = build({ ...okWorld(), users: { [TARGET]: confirmed(TARGET, patch as Partial<AuthUser>) } });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(409);
    expect(w.calls.updateUserById).toHaveLength(0);
    expect(w.calls.rpc.map((c) => [c.fn, c.args.p_ok])).toEqual([['admin_pwreset_begin', undefined], ['admin_pwreset_complete', false]]);
    await expectNoLeak(res, w.calls);
  });

  it('destino inexistente en Auth tras autorizar la BD → 409 sin cambios', async () => {
    const w = build({ ...okWorld(), users: {} });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(409);
    expect(w.calls.updateUserById).toHaveLength(0);
  });

  it('Auth rechaza el cambio → 500, cierre fallido y ni rastro de la contraseña en la respuesta, los logs ni la BD', async () => {
    const w = build({ ...okWorld(), updateError: true });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(500);
    expect(w.calls.rpc.map((c) => [c.fn, c.args.p_ok])).toEqual([['admin_pwreset_begin', undefined], ['admin_pwreset_complete', false]]);
    await expectNoLeak(res, w.calls);
  });

  it('error inesperado (excepción de Auth) → 500 genérico sin mensaje ni pila en logs', async () => {
    const w = build(okWorld());
    w.deps.createAdminClient = () => {
      throw new Error(`fallo con datos sensibles ${MARKER}`);
    };
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('sensibles');
    expect(logged.join('\n')).not.toContain('sensibles');
    expect(logged.join('\n')).not.toContain(MARKER);
  });
});

describe('admin-reset-password · caso válido: alcance mínimo y contraseña fuera de logs', () => {
  it('cambia solo la contraseña del destino pedido, en el orden begin → update → complete(true)', async () => {
    const w = build(okWorld());
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(200);
    expect(w.calls.updateUserById).toEqual([{ id: TARGET, attrs: { password: MARKER } }]);
    expect(w.calls.rpc.map((c) => c.fn)).toEqual(['admin_pwreset_begin', 'admin_pwreset_complete']);
    expect(w.calls.rpc[1].args.p_ok).toBe(true);
    expect(w.calls.rpc.every((c) => c.args.p_actor === ACTOR && c.args.p_target === TARGET)).toBe(true);
  });

  it('devuelve la contraseña una sola vez, sin caché; no aparece en logs, parámetros RPC ni cabeceras', async () => {
    const w = build(okWorld());
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ email: confirmed(TARGET).email, temporary_password: MARKER });
    expect(logged.join('\n')).not.toContain(MARKER);
    expect(JSON.stringify(w.calls.rpc)).not.toContain(MARKER);
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(MARKER);
  });

  it('si falla el registro del cierre, la contraseña ya cambiada se entrega y el log contiene solo el código de error', async () => {
    const w = build({ ...okWorld(), rpc: { admin_pwreset_complete: { error: { code: '42501' } } } });
    const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), w.deps);
    expect(res.status).toBe(200);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('42501');
    expect(logged.join('\n')).not.toContain(MARKER);
    expect(logged.join('\n')).not.toContain(TARGET);
  });

  it('con el generador real la contraseña tampoco llega a ningún log (barrido de varias operaciones)', async () => {
    const seen: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const w = build(okWorld());
      const res = await handleRequest(request({ action: 'reset', user_id: TARGET }), { ...w.deps, generatePassword: undefined });
      seen.push(((await res.json()) as { temporary_password: string }).temporary_password);
    }
    expect(new Set(seen).size).toBe(25);
    for (const password of seen) expect(logged.join('\n')).not.toContain(password);
  });
});
