-- ROLLBACK de 20261208100000_dermapex_admin_pwreset_scope.sql
--
-- ATENCIÓN: restablece el comportamiento ANTERIOR, que tiene los hallazgos F1 (coordinación DERMAPEX
-- puede restablecer cuentas con acceso a COAMO que no coordina), F2 (complete sin begin) y F4 (límite
-- de frecuencia no serializado). Úsese solo si el endurecimiento bloquea una operación legítima y
-- mientras se corrige; mientras esté aplicado, valorar desplegar la Edge Function con el listado
-- desactivado o retirar el acceso de coordinación a la pantalla.
--
-- No se ejecuta con `supabase db push` (carpeta fuera de supabase/migrations). Ejecutar a mano en el
-- SQL Editor (o `psql`) como propietario, en una transacción. Idempotente. No toca tablas ni datos
-- (app_private.admin_actions conserva su historial).
--
-- Los cuerpos de las tres funciones públicas son COPIA LITERAL de 20261119100000_dermapex_admin_password_reset.sql.

begin;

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
   order by p.full_name nulls last, p.id;
end;
$$;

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

  -- Freno ante abuso o bucles: como máximo 10 operaciones por coordinador y hora.
  if (select count(*) from app_private.admin_actions
       where actor_id = p_actor and action = 'password_reset' and outcome = 'started'
         and at > timezone('utc', now()) - interval '1 hour') >= 10 then
    raise exception 'Demasiados restablecimientos en la última hora' using errcode = '54000';
  end if;

  -- Contraseña temporal ⇒ cambio obligatorio en el primer acceso (sistema ya existente).
  update public.profiles set must_change_password = true where id = p_target;

  -- Auth es compartido con COAMO: si la cuenta tiene también perfil COAMO, la contraseña temporal
  -- sería válida allí, de modo que también se le exige cambiarla.
  if to_regclass('public.coag_profiles') is not null then
    execute 'update public.coag_profiles set must_change_password = true where id = $1' using p_target;
  end if;

  insert into app_private.admin_actions (actor_id, target_id, action, outcome)
  values (p_actor, p_target, 'password_reset', 'started');
end;
$$;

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

  insert into app_private.admin_actions (actor_id, target_id, action, outcome)
  values (p_actor, p_target, 'password_reset', case when p_ok then 'succeeded' else 'failed' end);

  -- Cierra las sesiones abiertas con la contraseña anterior (si el esquema de Auth las expone).
  if p_ok and to_regclass('auth.sessions') is not null then
    execute 'delete from auth.sessions where user_id = $1' using p_target;
  end if;
end;
$$;

-- Retira los helpers añadidos (ya nadie los referencia tras restaurar las funciones).
drop function if exists app_private.admin_pwreset_scope_ok(uuid, uuid);
drop function if exists app_private.is_active_coordinator_of_app(uuid, text);

-- Privilegios idénticos a la migración original.
revoke all on function
  public.admin_pwreset_candidates(uuid),
  public.admin_pwreset_begin(uuid, uuid),
  public.admin_pwreset_complete(uuid, uuid, boolean)
from public, anon, authenticated;

grant execute on function
  public.admin_pwreset_candidates(uuid),
  public.admin_pwreset_begin(uuid, uuid),
  public.admin_pwreset_complete(uuid, uuid, boolean)
to service_role;

commit;
