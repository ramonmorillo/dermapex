# Auditoría · Edge Function `admin-reset-password` (Auth compartido DERMAPEX + COAMO)

Fecha: 2026-12-08 · Rama: `claude/ecstatic-turing-cfsvte` · Base: `main` @ `d3e7972`
Alcance: `supabase/functions/admin-reset-password/*`, migración `20261119100000_dermapex_admin_password_reset.sql`, helpers de acceso por aplicación (`20261007130000_*`, `20261007150000_*`).
Criterio de aceptación: **ninguna operación fuera del ámbito autorizado**.

> Se distingue siempre entre **dato** (observado/reproducido), **interpretación** y **recomendación**.
> No se accedió a producción: todo se ejecutó en un PostgreSQL 16 local y desechable (stubs de Supabase de `db-tests/00_*`) y con un cliente Supabase simulado. Usuarios 100 % sintéticos.

## 1. Resultado

| Veredicto | Detalle |
|---|---|
| Antes | **No cumplía** el criterio: 1 hallazgo alto (F1), 1 medio (F2), 2 bajos corregibles (F3, F4). |
| Después (este cambio) | Cumple en el entorno de prueba. F1–F4 corregidos y cubiertos por pruebas que fallan sin el arreglo. Quedan riesgos residuales y límites de la prueba (§5) que **requieren verificación en un entorno de staging con Auth real** antes de dar la auditoría por cerrada. |

## 2. Hallazgos

| ID | Sev. | Hallazgo | Estado |
|---|---|---|---|
| **F1** | Alta | **Escalada entre aplicaciones.** `admin_pwreset_begin` solo exigía que el destino fuese investigador DERMAPEX activo. Con `auth.users` compartido, una cuenta con acceso activo a COAMO —incluida **coordinación COAMO**— podía ser restablecida por una coordinación DERMAPEX que no coordina COAMO. La contraseña temporal se devuelve en claro y sirve para iniciar sesión en COAMO como esa persona. | Corregido (migración `20261208100000`) |
| **F2** | Media | `admin_pwreset_complete` no verificaba que existiera un `begin` previo: con `service_role` permitía **cerrar las sesiones de cualquier UUID** y escribir resultados falsos en `admin_actions`. No explotable desde la API (solo `service_role`), pero es un arma si la función o la clave se ven comprometidas. | Corregido |
| **F3** | Baja–media | Un solicitante **suspendido/borrado en Auth** con JWT aún vigente seguía llegando a la autorización de negocio (solo la frenaba `profiles`/`app_access`). | Corregido en la función (`handler.ts`) |
| **F4** | Baja | El límite de 10 restablecimientos/hora hacía *count-then-insert* sin serialización: peticiones simultáneas podían superarlo. | Corregido (bloqueo asesor por solicitante) |
| F5 | Info | `begin` marca `must_change_password = true` antes de que la función compruebe el estado en Auth; si la cuenta resulta suspendida/sin confirmar (409) queda marcada. Es el estado seguro y la cuenta no puede iniciar sesión. | Sin cambio (documentado) |
| F6 | Info | CORS `Access-Control-Allow-Origin: *`. La autenticación es por cabecera `Authorization` (no cookies), por lo que no abre CSRF; es endurecimiento opcional. | Sin cambio: requiere conocer los orígenes de despliegue |

## 3. Qué se verificó y estaba correcto (datos)

- Identidad del solicitante: solo del JWT validado contra Auth (`auth.getUser`); campos `actor`/`p_actor` del cuerpo se ignoran (tests/adminResetPasswordHandler.test.ts, «la identidad del solicitante sale SOLO del JWT»).
- `anon`/`authenticated` **sin EXECUTE** sobre las funciones `admin_pwreset_*` y sin lectura de `app_private.admin_actions` (96_*).
- Solicitante rechazado si: no es coordinación DERMAPEX, perfil inactivo, acceso DERMAPEX revocado o inexistente, rol DERMAPEX = investigador, `NULL` (96_*, 97_* B1–B6).
- Destino rechazado si: es el propio solicitante, otra coordinación, inactivo, sin acceso DERMAPEX, inexistente, cuenta solo-COAMO con perfil DERMAPEX automático (96_*, 97_* A5–A8).
- Respuesta uniforme `42501` (403) ante cualquier destino inválido: no hay oráculo de existencia/estado de cuentas para un solicitante no autorizado. El listado denegado no consulta Auth (no filtra correos).
- Destinos suspendidos, borrados, sin correo o sin confirmar: no se cambia la contraseña (409), se registra `failed`.
- Contraseña: 16 caracteres, Web Crypto con muestreo con rechazo; no aparece en logs (`console.*`), parámetros RPC, cabeceras ni cuerpos de error; el único log posible es el código de error del cierre. La respuesta lleva `Cache-Control: no-store`. `admin_actions` no tiene columnas de contraseña, token ni correo.
- Sin efectos sobre pacientes, visitas, pertenencias a centros, roles ni `app_access` (96_*, 97_* F1–F2).

## 4. Interpretación sobre roles y centros

- **Centros.** En DERMAPEX la coordinación es **global** (`is_coordinator()` ⇒ acceso a todos los centros, `20261007130000`). El restablecimiento sigue ese modelo: no se acota por centro. Si la política deseada fuese coordinación *por centro*, habría una brecha tanto aquí como en el resto del esquema; el código no lo indicaba, así que no se asumió. **Confirmado por el IP (2026-12-08):** la coordinación DERMAPEX la ejerce una única persona (el IP) y los investigadores se distribuyen por centro; el modelo global es el pretendido y no hay brecha por este motivo.
- **Doble acceso.** La migración `20261007130000` documenta como decisión del IP (2026-10-07) que la coordinación de ambos estudios recae en la misma persona. Por eso la regla nueva **no prohíbe** restablecer cuentas de doble acceso, sino que exige que el solicitante coordine también cada aplicación adicional del destino. Esta decisión se toma del comentario de la migración. **Consecuencia operativa a verificar:** para restablecer a un investigador con acceso activo a COAMO, la cuenta de coordinación del IP debe tener también acceso COAMO activo con rol `coordinator`; si no, esos destinos quedarán fuera de su listado.
- **Procedimiento (confirmado por el IP, 2026-12-08):** el acceso lo solicitan de nuevo los propios coinvestigadores de cada estudio y el IP es el único responsable de reiniciar claves cuando haga falta. Es coherente con el diseño: la función solo la pueden usar coordinaciones activas y el límite es de 10 restablecimientos/hora por coordinador. No se ha añadido ninguna vía de autoservicio.
- Una aplicación desconocida en `app_access` **falla cerrada** (nadie la coordina).

## 5. Pruebas ejecutadas (todas en entorno desechable)

| Capa | Fichero | Resultado |
|---|---|---|
| BD, ámbito entre apps, roles, desactivados, `complete`, límites | `db-tests/97_dermapex_admin_password_reset_scope.sql` (13 cuentas sintéticas) | Pasa con el arreglo. **Sin él fallan** A1 (acepta restablecer cuenta con COAMO), C1, E1 y E7 (los demás de cada bloque quedan enmascarados por la transacción abortada, no se cuentan como evidencia). |
| BD, autorización básica y registro | `db-tests/96_*` | Pasa (sin cambios). |
| Suite completa SQL | `scripts/test-db.sh` sobre BD vacía | 626 aserciones OK. |
| HTTP/logs | `tests/adminResetPasswordHandler.test.ts` (25 casos) | Pasa. 5 mutaciones deliberadas (quitar control de baneado, loguear la contraseña, ignorar el 403, tomar `actor` del cuerpo, quitar `no-store`) son detectadas. |
| Suite completa | `npx vitest run` | 227 OK, 4 omitidos (preexistentes). |
| Concurrencia (manual, no incluida como test) | 2 sesiones + 4 simultáneas | El bloqueo serializa; con 9 previas y 4 peticiones simultáneas pasa 1 (total = 10). |
| Rollback | ver §7 | Firma (definición + ACL) idéntica al estado previo; arreglo reaplicable. |

**Límites de la prueba (importante):**
1. No hay GoTrue real: `auth.users` es un stub y el cliente es un doble. No se ha probado el comportamiento real de `getUser`/`updateUserById`, de `auth.sessions` ni el campo `banned_until` devuelto por `getUser` (se asume, según el tipo `User` de supabase-js, que viene informado).
2. No hay Deno: `handler.ts` pasa `tsc --strict`, pero **`index.ts` (import `npm:`) y el despliegue no se han ejecutado**.
3. `verify_jwt` no está fijado en el repositorio (no hay `supabase/config.toml`): depende de cómo se despliega. La función se protege igualmente con `getUser`, pero conviene desplegar con `verify_jwt` activo.
4. No se auditaron otras funciones (`search-cima-medications`) ni el frontend más allá de `adminUserService.ts`.
5. **Riesgo residual aceptado:** si el solicitante pierde su autorización entre `begin` y `complete` (milisegundos), la contraseña ya está cambiada y `complete` se rechaza, de modo que no se registra el cierre ni se cierran sesiones. Se prefirió no volver a evaluar el ámbito en `complete` para no perder el rastro de auditoría de un cambio ya hecho.

## 6. Cambios incluidos

- `supabase/migrations/20261208100000_dermapex_admin_pwreset_scope.sql` — helpers `is_active_coordinator_of_app` y `admin_pwreset_scope_ok`; `candidates`, `begin` y `complete` reescritos (mismas firmas y permisos).
- `supabase/functions/admin-reset-password/handler.ts` (lógica, inyectable) + `index.ts` (cableado fino). Comportamiento idéntico salvo F3 y captura de errores inesperados sin volcar mensaje/pila.
- `supabase/rollbacks/20261208100000_dermapex_admin_pwreset_scope_rollback.sql` — fuera de `migrations/` a propósito (no lo ejecuta `supabase db push`).
- Pruebas: `db-tests/97_*`, `tests/adminResetPasswordHandler.test.ts`.

Efecto funcional esperado: una coordinación **solo-DERMAPEX** deja de ver (y de poder restablecer) a los investigadores que además tienen acceso activo a COAMO. Es el comportamiento buscado; en producción puede percibirse como "han desaparecido investigadores del listado" (ver §8).

## 7. Despliegue y rollback

Los dos componentes son compatibles entre sí en cualquier orden (misma firma RPC y mismos códigos de error).

**Despliegue (primero staging, luego producción, por quien tenga acceso):**
1. Aplicar `20261208100000_dermapex_admin_pwreset_scope.sql` (migración normal).
2. Desplegar la función: `supabase functions deploy admin-reset-password` (con `verify_jwt` activo).
3. Comprobar con cuentas de prueba (§8).

**Rollback de la base de datos** (restaura el comportamiento anterior, con F1/F2/F4 de nuevo presentes):
```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/rollbacks/20261208100000_dermapex_admin_pwreset_scope_rollback.sql
```
Si la migración se aplicó con `supabase db push`, además hay que retirar su registro para no reaplicarla por error:
```sql
delete from supabase_migrations.schema_migrations where version = '20261208100000';
```
No toca tablas ni datos; `app_private.admin_actions` conserva su historial. Verificado: tras *arreglo → rollback* las tres funciones tienen definición y ACL idénticas a las de `20261119100000`.

**Rollback de la función:** redesplegar la versión anterior (`git revert` del commit de este cambio en `handler.ts`/`index.ts`, o `supabase functions deploy` desde `main`). Es compatible con la BD con o sin arreglo.

**Mitigación si hay que dejar el rollback aplicado:** F1 solo es explotable por una coordinación DERMAPEX activa; retirar temporalmente la pantalla/ruta de restablecimiento o desplegar la función rechazando `reset` hasta corregir.

## 8. Verificación recomendada en staging (no hecha aquí)

1. Cuentas: coordinación solo-DERMAPEX, coordinación en ambos estudios, investigador con y sin COAMO, investigador suspendido en Auth, solicitante suspendido con JWT vigente.
2. Confirmar contra GoTrue real: 403 para destino con COAMO desde coordinación solo-DERMAPEX; 401 para solicitante suspendido; la contraseña temporal no aparece en *Edge Function Logs* ni en los logs de Postgres/Auth.
3. Inventario de impacto en producción (consulta de **solo lectura**, a ejecutar por quien tenga acceso; no se ha ejecutado aquí): cuentas con acceso activo a ambas aplicaciones.
```sql
select u.id, p.role as rol_dermapex, cp.role as rol_coag
from app_private.app_access d
join app_private.app_access c on c.user_id = d.user_id and c.app_code = 'coag' and c.is_active
join auth.users u on u.id = d.user_id
left join public.profiles p on p.id = d.user_id
left join public.coag_profiles cp on cp.id = d.user_id
where d.app_code = 'dermapex' and d.is_active;
```
