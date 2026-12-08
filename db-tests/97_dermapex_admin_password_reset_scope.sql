-- SOLO PARA PRUEBAS LOCALES (BD desechable). NUNCA ejecutar contra un proyecto Supabase.
-- DERMAPEX · Restablecimiento administrativo de contraseña: ÁMBITO con Auth compartido con COAMO.
-- Pruebas NEGATIVAS con usuarios sintéticos (prefijo 9700...). Criterio de aceptación: ninguna
-- operación fuera del ámbito autorizado. Complementa a 96_* (autorización básica y registro).
--
-- Regla bajo prueba: coordinación DERMAPEX solo puede restablecer a un investigador DERMAPEX activo
-- cuyas OTRAS aplicaciones activas (p. ej. COAMO) también coordine el solicitante (coordinación
-- activa en esa aplicación). Si no, la contraseña temporal daría acceso a COAMO a quien no lo tiene.
--
-- Cuentas sintéticas (D = DERMAPEX, C = COAMO):
--   01 coordinación D                        (solicitante sin COAMO)
--   02 investigador D  + investigador C      (destino con doble acceso)
--   03 investigador D  + coordinación C      (destino con doble acceso, coordinación en C)
--   04 coordinación D  + coordinación C      (solicitante con coordinación en ambos estudios)
--   05 investigador D                        (destino simple)
--   06 investigador D  + C con acceso revocado
--   07 solo investigador C                   (perfil D automático, sin acceso D)
--   08 solo coordinación C
--   09 investigador D  + coordinación C      (como SOLICITANTE: rol D insuficiente)
--   10 coordinación D con acceso D revocado
--   11 coordinación D sin fila de acceso
--   12 investigador D con acceso D revocado + C activo
--   13 coordinación D + coordinación C con acceso C revocado (solicitante)

\set ON_ERROR_STOP on
\set QUIET on

grant usage on schema dermapex_test to service_role;
grant execute on all functions in schema dermapex_test to service_role;

-- auth.sessions no existe en el stub local: se crea para comprobar el alcance del cierre de sesiones.
create table if not exists auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid not null);

insert into auth.users (id, email)
select ('97000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'u' || lpad(n::text, 2, '0') || '@scope97.test'
  from generate_series(1, 13) n;

-- DERMAPEX: acceso explícito (salvo 07, 08, 11; 10 y 12 quedan revocados) y roles
insert into app_private.app_access (user_id, app_code, is_active)
select id, 'dermapex', true from auth.users
 where id::text like '97000000%' and right(id::text, 2) not in ('07', '08', '11');
update app_private.app_access set is_active = false
 where app_code = 'dermapex' and user_id in ('97000000-0000-4000-8000-000000000010', '97000000-0000-4000-8000-000000000012');
update public.profiles set role = 'coordinator'
 where id in ('97000000-0000-4000-8000-000000000001', '97000000-0000-4000-8000-000000000004',
              '97000000-0000-4000-8000-000000000010', '97000000-0000-4000-8000-000000000011',
              '97000000-0000-4000-8000-000000000013');
update public.profiles set must_change_password = false where id::text like '97000000%';

-- COAMO: altas administrativas reales (coag_private.provision_user)
select coag_private.provision_user('u02@scope97.test', 'investigator');
select coag_private.provision_user('u03@scope97.test', 'coordinator');
select coag_private.provision_user('u04@scope97.test', 'coordinator');
select coag_private.provision_user('u06@scope97.test', 'investigator');
select coag_private.provision_user('u07@scope97.test', 'investigator');
select coag_private.provision_user('u08@scope97.test', 'coordinator');
select coag_private.provision_user('u09@scope97.test', 'coordinator');
select coag_private.provision_user('u12@scope97.test', 'investigator');
select coag_private.provision_user('u13@scope97.test', 'coordinator');
select app_private.set_app_access('u06@scope97.test', 'coag', false);
select app_private.set_app_access('u13@scope97.test', 'coag', false);
update public.coag_profiles set must_change_password = false where id::text like '97000000%';

-- Sesiones abiertas de todas las cuentas sintéticas
insert into auth.sessions (user_id) select id from auth.users where id::text like '97000000%';

create temp table _snap as
  select (select count(*) from public.patients) pat, (select count(*) from public.visits) vis,
         (select count(*) from app_private.app_access) acc,
         (select count(*) from public.center_memberships) mem,
         (select count(*) from public.coag_center_memberships) cmem;
grant all on _snap to public;

-- ── A. Alcance entre aplicaciones: destinos con acceso a COAMO que el solicitante NO coordina ──
begin;
set local role service_role;
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000002')$$,
  'A1 coordinación solo-DERMAPEX NO puede restablecer a un investigador con acceso activo a COAMO (tomaría su cuenta COAMO)');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000003')$$,
  'A2 ni a un investigador DERMAPEX que es coordinación COAMO (escalada a coordinación COAMO)');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000013','97000000-0000-4000-8000-000000000002')$$,
  'A3 coordinación D con acceso COAMO revocado no cubre el ámbito COAMO del destino');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000009','97000000-0000-4000-8000-000000000005')$$,
  'A4 coordinación COAMO con rol DERMAPEX de investigador no puede restablecer en DERMAPEX');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000008','97000000-0000-4000-8000-000000000005')$$,
  'A5 coordinación solo-COAMO (sin acceso DERMAPEX) rechazada');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000007')$$,
  'A6 cuenta solo-COAMO (perfil DERMAPEX automático, sin acceso) rechazada');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000012')$$,
  'A7 acceso DERMAPEX revocado y COAMO activo: rechazada');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000008')$$,
  'A8 coordinación solo-COAMO como destino: rechazada');
reset role;
select dermapex_test.expect((select count(*) from app_private.admin_actions where actor_id::text like '97000000%') = 0, 'A9 ningún intento rechazado deja registro de inicio');
select dermapex_test.expect(not exists (select 1 from public.profiles where id::text like '97000000%' and must_change_password),
  'A10 ningún perfil DERMAPEX alterado por intentos rechazados');
select dermapex_test.expect(not exists (select 1 from public.coag_profiles where id::text like '97000000%' and must_change_password),
  'A11 ningún perfil COAMO alterado por intentos rechazados');
commit;

-- ── B. Solicitantes no autorizados (DERMAPEX) ──
begin;
set local role service_role;
select dermapex_test.expect_fail($$select * from public.admin_pwreset_candidates('97000000-0000-4000-8000-000000000010')$$, 'B1 coordinación con acceso DERMAPEX revocado: listado rechazado');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000010','97000000-0000-4000-8000-000000000005')$$, 'B2 ... y restablecimiento rechazado');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000011','97000000-0000-4000-8000-000000000005')$$, 'B3 coordinación sin fila de acceso: rechazada');
select dermapex_test.expect_fail($$select * from public.admin_pwreset_candidates('97000000-0000-4000-8000-000000000009')$$, 'B4 coordinación COAMO con rol DERMAPEX de investigador: listado rechazado');
select dermapex_test.expect_fail($$select * from public.admin_pwreset_candidates('97000000-0000-4000-8000-000000000008')$$, 'B5 coordinación solo-COAMO: listado rechazado');
select dermapex_test.expect_fail($$select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-0000000000aa')$$, 'B6 destino inexistente');
commit;

-- ── C. El listado respeta el mismo ámbito (la interfaz no debe ofrecer lo que luego se rechaza) ──
begin;
set local role service_role;
select dermapex_test.expect((select array_agg(right(id::text, 2) order by id) from public.admin_pwreset_candidates('97000000-0000-4000-8000-000000000001') where id::text like '97000000%')
                            = array['05', '06'], 'C1 coordinación solo-DERMAPEX ve únicamente destinos sin COAMO activo (05, 06)');
select dermapex_test.expect((select array_agg(right(id::text, 2) order by id) from public.admin_pwreset_candidates('97000000-0000-4000-8000-000000000004') where id::text like '97000000%')
                            = array['02', '03', '05', '06', '09'], 'C2 coordinación en ambos estudios ve además los de doble acceso (02, 03, 09), nunca 07, 08, 12 ni a sí misma');
commit;

-- ── D. Casos permitidos (deben seguir funcionando) ──
begin;
set local role service_role;
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000005');
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000006');
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000004','97000000-0000-4000-8000-000000000002');
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000004','97000000-0000-4000-8000-000000000003');
reset role;
select dermapex_test.expect((select must_change_password from public.profiles where id = '97000000-0000-4000-8000-000000000005'), 'D1 destino simple: cambio obligatorio marcado');
select dermapex_test.expect((select must_change_password from public.coag_profiles where id = '97000000-0000-4000-8000-000000000002'), 'D2 doble acceso por coordinación en ambos: cambio obligatorio también en COAMO');
select dermapex_test.expect(not (select must_change_password from public.profiles where id = '97000000-0000-4000-8000-000000000012'), 'D3 cuentas ajenas no alteradas');
commit;

-- ── E. complete(): atado a un begin previo, de un solo uso, sin efectos fuera de ámbito ──
begin;
set local role service_role;
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000010', true)$$,
  'E1 complete sin begin previo no cierra sesiones de una cuenta cualquiera (coordinación con acceso revocado)');
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000004', true)$$,
  'E2 complete sin begin previo no cierra sesiones de otra coordinación');
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000002', true)$$,
  'E3 complete de un destino de doble acceso sin begin del propio solicitante');
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000007', false)$$,
  'E4 tampoco se puede registrar un resultado "failed" sin begin previo (falsificación del registro)');
commit;

-- Secuencia válida y sus límites
begin;
set local role service_role;
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000005');
select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000005', true);
reset role;
select dermapex_test.expect(not exists (select 1 from auth.sessions where user_id = '97000000-0000-4000-8000-000000000005'), 'E5 sesiones del destino cerradas');
select dermapex_test.expect((select count(*) from auth.sessions where user_id::text like '97000000%') = 12, 'E6 sesiones del resto de cuentas intactas (solo se cerró la del destino)');
set local role service_role;
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000005', true)$$,
  'E7 un begin autoriza un único complete (sin repetición)');
-- complete de OTRO solicitante sobre el mismo destino
select public.admin_pwreset_begin('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000006');
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000004','97000000-0000-4000-8000-000000000006', true)$$,
  'E8 otra coordinación no puede cerrar la operación iniciada por 01');
-- begin caducado
reset role;
update app_private.admin_actions set at = at - interval '2 hours'
 where actor_id = '97000000-0000-4000-8000-000000000001' and target_id = '97000000-0000-4000-8000-000000000006';
set local role service_role;
select dermapex_test.expect_fail($$select public.admin_pwreset_complete('97000000-0000-4000-8000-000000000001','97000000-0000-4000-8000-000000000006', true)$$,
  'E9 un begin caducado (más de 10 minutos) no autoriza complete');
commit;

-- ── F. Sin efectos sobre datos clínicos, centros ni permisos ──
select dermapex_test.expect((select pat = (select count(*) from public.patients) and vis = (select count(*) from public.visits)
                                    and mem = (select count(*) from public.center_memberships)
                                    and cmem = (select count(*) from public.coag_center_memberships) from _snap), 'F1 pacientes, visitas y pertenencias a centros intactos');
select dermapex_test.expect((select acc = (select count(*) from app_private.app_access) from _snap), 'F2 autorizaciones por aplicación intactas');
select dermapex_test.expect(not exists (select 1 from information_schema.columns where table_schema = 'app_private' and table_name = 'admin_actions' and column_name ~* '(pass|token|secret|email)'),
  'F3 el registro administrativo no tiene columnas de contraseña, token ni correo');
