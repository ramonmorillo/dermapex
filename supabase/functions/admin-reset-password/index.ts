// Edge Function: restablecimiento administrativo de contraseña de un investigador DERMAPEX.
//
// Seguridad (todo se decide en el servidor; la interfaz solo oculta el acceso a quien no es coordinación):
//   1. verify_jwt = true (la plataforma rechaza peticiones sin JWT del proyecto) Y, además, el JWT se
//      verifica contra Auth (auth.getUser) para obtener la identidad real del solicitante.
//   2. La autorización (coordinación DERMAPEX activa; destino = investigador DERMAPEX activo, distinto
//      del solicitante; y, con Auth compartido, coordinación también de cada OTRA aplicación en la que el
//      destino tenga acceso activo) la hacen las funciones public.admin_pwreset_* (migraciones
//      20261119100000 y 20261208100000), que solo ejecuta service_role. Un solicitante suspendido o
//      borrado en Auth se rechaza aquí aunque su JWT no haya caducado.
//   3. La clave service_role (SUPABASE_SERVICE_ROLE_KEY) la inyecta la plataforma en el entorno de la
//      función: no está en el frontend, en GitHub ni en ningún archivo del repositorio.
//   4. La contraseña temporal se genera aquí (Web Crypto), se aplica con auth.admin.updateUserById y se
//      devuelve UNA vez en la respuesta. No se registra, no se guarda y no va en la URL.
//   5. Se marca must_change_password = true ANTES de cambiar la contraseña; se registra la operación
//      (quién, a quién, cuándo, resultado) sin contraseñas ni tokens.
//   6. La lógica vive en handler.ts (inyectable; la prueba tests/adminResetPasswordHandler.test.ts).
import { createClient } from 'npm:@supabase/supabase-js@2.53.0';

import { type AdminClientLike, handleRequest } from './handler.ts';

Deno.serve((request) =>
  handleRequest(request, {
    supabaseUrl: Deno.env.get('SUPABASE_URL'),
    serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
    createAdminClient: (url, key) =>
      createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) as unknown as AdminClientLike,
  }),
);
