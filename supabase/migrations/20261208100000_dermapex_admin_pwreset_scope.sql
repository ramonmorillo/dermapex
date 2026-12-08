-- DERMAPEX · Restablecimiento administrativo de contraseña: acotar el ámbito con Auth compartido con
-- COAMO (endurecimiento de 20261119100000). Informe: docs/audit/DERMAPEX_AUDITORIA_ADMIN_RESET_PASSWORD.md
--
-- Problema corregido (hallazgo F1): auth.users es único y compartido. Coordinación DERMAPEX podía
-- restablecer a cualquier investigador DERMAPEX activo aunque la cuenta tuviese también acceso a
-- COAMO (incluida coordinación COAMO). La contraseña temporal permite entrar en COAMO como esa
-- persona, es decir, una operación fuera del ámbito del solicitante.
--
-- Regla nueva: además de las condiciones previas (destino = investigador DERMAPEX activo, distinto
-- del solicitante), por CADA otra aplicación en la que el destino tenga acceso activo, el solicitante
-- debe ser coordinación activa de esa aplicación. Una aplicación desconocida falla cerrado.
-- La coordinación de ambos estudios (decisión del IP, 2026-10-07) sigue pudiendo restablecer a las
-- cuentas de doble acceso.
--
-- Además (hallazgos F2 y F4):
--   · admin_pwreset_complete solo vale para una operación iniciada por el MISMO solicitante sobre el
--     MISMO destino en los últimos 10 minutos y de un solo uso. Antes, con service_role, permitía
--     cerrar sesiones o registrar resultados de cualquier cuenta sin begin previo.
--   · admin_pwreset_begin serializa por solicitante (bloqueo asesor de transacción) para que el
--     límite de 10 por hora no se supere con peticiones simultáneas.
--
-- No cambia tablas ni datos. Rollback: supabase/rollbacks/20261208100000_dermapex_admin_pwreset_scope_rollback.sql

-- ── Coordinación activa de un actor en una aplicación (parametrizada: auth.uid() es nulo con service_role) ──

create or replace function app_private.is_active_coordinator_of_app(p_actor uuid, p_app text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_actor is null then
    return false;
  end if;

  if p_app = 'dermapex' then
    return app_private.is_active_dermapex_coordinator(p_actor);
  elsif p_app = 'coag' then
    -- Si el esquema COAMO no existe, nadie coordina COAMO (falla cerrado).
    if to_regclass('public.coag_profiles') is null then
      return false;
    end if;
    return exists (
      select 1
        from public.coag_profiles p
        join app_private.app_access a on a.user_id = p.id and a.app_code = 'coag' and a.is_active
       where p.id = p_actor and p.is_active and p.role = 'coordinator'
    );
  end if;

  return false;
end;
$$;

-- ¿Cubre el solicitante todas las aplicaciones (distintas de DERMAPEX) a las que el destino tiene acceso activo?
create or replace function app_private.admin_pwreset_scope_ok(p_actor uuid, p_target uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1
      from app_private.app_access t
     where t.user_id = p_target and t.is_active and t.app_code <> 'dermapex'
       and not app_private.is_active_coordinator_of_app(p_actor, t.app_code)
  );
$$;

-- ── Listado: solo destinos que el solicitante puede realmente restablecer ───

create or replace function public.admin_pwreset_candidates(p_actor uuid)
returns table (id uuid, full_name text, must_change_password boolean, center_codes text[])
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not app_private.is_active_dermapex_coordinator(p_actor) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;

  return query
  select p.id,
         p.full_name,
         p.must_change_password,
         coalesce(
           (select array_agg(c.code order by c.code)
              from public.center_memberships cm
              join public.centers c on c.id = cm.center_id
             where cm.profile_id = p.id),
           array[]::text[])
    from public.profiles p
    join app_private.app_access a on a.user_id = p.id and a.app_code = 'dermapex' and a.is_active
   where p.is_active and p.role = 'investigator' and p.id <> p_actor
     and app_private.admin_pwreset_scope_ok(p_actor, p.id)
   order by p.full_name nulls last, p.id;
end;
$$;

-- ── Inicio: autorización + ámbito entre aplicaciones + límite serializado ───

create or replace function public.admin_pwreset_begin(p_actor uuid, p_target uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not app_private.is_active_dermapex_coordinator(p_actor) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;

  if p_target is null or p_target = p_actor then
    raise exception 'Cuenta no válida para el restablecimiento' using errcode = '42501';
  end if;

  if not exists (
    select 1
      from public.profiles p
      join app_private.app_access a on a.user_id = p.id and a.app_code = 'dermapex' and a.is_active
     where p.id = p_target and p.is_active and p.role = 'investigator'
  ) then
    raise exception 'Cuenta no válida para el restablecimiento' using errcode = '42501';
  end if;

  -- Auth es compartido: no se restablece una cuenta con acceso activo a otra aplicación que el
  -- solicitante no coordina (la contraseña temporal serviría también allí).
  if not app_private.admin_pwreset_scope_ok(p_actor, p_target) then
    raise exception 'Cuenta no válida para el restablecimiento' using errcode = '42501';
  end if;

  -- Serializa las operaciones del mismo solicitante: el recuento de abajo no se puede esquivar
  -- con peticiones simultáneas.
  perform pg_advisory_xact_lock(hashtextextended('dermapex:admin_pwreset:' || p_actor::text, 0));

  if (select count(*) from app_private.admin_actions
       where actor_id = p_actor and action = 'password_reset' and outcome = 'started'
         and at > timezone('utc', now()) - interval '1 hour') >= 10 then
    raise exception 'Demasiados restablecimientos en la última hora' using errcode = '54000';
  end if;

  update public.profiles set must_change_password = true where id = p_target;

  if to_regclass('public.coag_profiles') is not null then
    execute 'update public.coag_profiles set must_change_password = true where id = $1' using p_target;
  end if;

  insert into app_private.admin_actions (actor_id, target_id, action, outcome)
  values (p_actor, p_target, 'password_reset', 'started');
end;
$$;

-- ── Cierre: solo de una operación iniciada por el mismo solicitante sobre el mismo destino ──

create or replace function public.admin_pwreset_complete(p_actor uuid, p_target uuid, p_ok boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not app_private.is_active_dermapex_coordinator(p_actor) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;

  -- Debe existir un begin reciente, de este solicitante sobre este destino, aún sin cerrar.
  if p_target is null or not exists (
    select 1
      from app_private.admin_actions s
     where s.actor_id = p_actor and s.target_id = p_target
       and s.action = 'password_reset' and s.outcome = 'started'
       and s.at > timezone('utc', now()) - interval '10 minutes'
       and not exists (
         select 1 from app_private.admin_actions e
          where e.actor_id = s.actor_id and e.target_id = s.target_id
            and e.action = 'password_reset' and e.outcome in ('succeeded', 'failed') and e.id > s.id
       )
  ) then
    raise exception 'Operación no iniciada' using errcode = '42501';
  end if;

  insert into app_private.admin_actions (actor_id, target_id, action, outcome)
  values (p_actor, p_target, 'password_reset', case when p_ok then 'succeeded' else 'failed' end);

  if p_ok and to_regclass('auth.sessions') is not null then
    execute 'delete from auth.sessions where user_id = $1' using p_target;
  end if;
end;
$$;

-- Solo service_role (Edge Function). Los helpers nuevos no son invocables desde la API.
revoke all on function
  app_private.is_active_coordinator_of_app(uuid, text),
  app_private.admin_pwreset_scope_ok(uuid, uuid),
  public.admin_pwreset_candidates(uuid),
  public.admin_pwreset_begin(uuid, uuid),
  public.admin_pwreset_complete(uuid, uuid, boolean)
from public, anon, authenticated;

grant execute on function
  public.admin_pwreset_candidates(uuid),
  public.admin_pwreset_begin(uuid, uuid),
  public.admin_pwreset_complete(uuid, uuid, boolean)
to service_role;
