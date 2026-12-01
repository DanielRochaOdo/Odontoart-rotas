UPDATE public.empresas
SET codigo = regexp_replace(btrim(codigo), '\.[0-9]+$', ''),
    updated_at = now()
WHERE codigo IS NOT NULL
  AND btrim(codigo) ~ '\.[0-9]+$';

ALTER TABLE public.empresas
  ADD CONSTRAINT empresas_codigo_no_decimal_suffix_chk
  CHECK (codigo IS NULL OR codigo !~ '\.[0-9]+$');
