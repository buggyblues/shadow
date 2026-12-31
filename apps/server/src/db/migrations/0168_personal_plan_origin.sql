-- The broker and the cloud offer must agree on a fixed API origin.
-- Absence of a supported row means the connection cannot be delegated.
CREATE OR REPLACE FUNCTION workload_model_origin_v1(pid text, protocol_id text, root text)
RETURNS TABLE(vendor text) LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE ROWS 1
SET search_path=pg_catalog AS $$
  SELECT o.vendor FROM (VALUES
    ('deepseek','ninoid.model-providers:deepseek','openai-compatible','https://api.deepseek.com/v1'),
    ('chatgpt','ninoid.model-providers:chatgpt-plan','chatgpt-plan','https://api.openai.com/v1'),
    ('openai','ninoid.model-providers:openai','openai','https://api.openai.com/v1')
  ) o(vendor,provider,protocol,origin)
  WHERE o.provider=pid AND o.protocol=protocol_id AND o.origin=root;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION workload_model_origin_v1(text,text,text) FROM PUBLIC;
