-- ============================================================================
-- CONFIGURACIÓN PRIVADA DE SUPABASE PARA LEXVAULT
-- Instrucciones:
-- 1. Entra en https://supabase.com -> Tu Proyecto -> SQL Editor
-- 2. Pega todo este código y pulsa "Run" (Ejecutar)
-- 3. Este script bloquea el acceso anonimo/publico. La sincronizacion actual
--    con una clave anon no funcionara hasta configurar autenticacion privada.
-- ============================================================================

-- 1. Tabla de Expedientes / Casos
CREATE TABLE IF NOT EXISTS public.cases (
    name TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Tabla de Documentos Jurídicos y Pruebas
CREATE TABLE IF NOT EXISTS public.documents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    original_name TEXT,
    type TEXT NOT NULL DEFAULT 'pdf',
    case_name TEXT NOT NULL,
    subfolder TEXT NOT NULL DEFAULT 'Otros',
    size TEXT DEFAULT '0.00 MB',
    date TEXT,
    status TEXT DEFAULT 'reviewed',
    confidence TEXT DEFAULT 'media',
    review_reason TEXT,
    summary TEXT,
    content_text TEXT,
    storage_path TEXT,
    public_url TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2b. Asunto (procedimiento) dentro de cada cliente: Cliente / Asunto / Categoría.
--     Si la tabla ya existía de una versión anterior, esta línea añade la columna sin borrar datos.
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS asunto TEXT NOT NULL DEFAULT 'General';

-- 3. Revocar acceso público y conservar privilegios solo para service_role.
--    LexVault no debe usar service_role desde el cliente ni desde una app local compartida.
GRANT USAGE ON SCHEMA public TO service_role;
REVOKE ALL ON TABLE public.cases FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.documents FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cases TO service_role;
GRANT ALL ON TABLE public.documents TO service_role;

ALTER TABLE public.cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;

-- Eliminar las políticas abiertas que instalaban versiones anteriores del script.
DROP POLICY IF EXISTS "Acceso completo a cases" ON public.cases;
DROP POLICY IF EXISTS "Acceso completo a documents" ON public.documents;

-- 4. Crear un bucket privado para archivos jurídicos.
INSERT INTO storage.buckets (id, name, public)
VALUES ('lexvault-files', 'lexvault-files', false)
ON CONFLICT (id) DO UPDATE SET public = false;

-- Eliminar las políticas de acceso anonimo de versiones anteriores.
-- No se crean políticas nuevas: RLS deniega el acceso a anon/authenticated.
DROP POLICY IF EXISTS "Acceso publico lectura lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso subida lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso actualizacion lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso borrado lexvault-files" ON storage.objects;
