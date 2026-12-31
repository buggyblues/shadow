-- Preserve existing private authorship separately from buyer-supplied text.
ALTER TABLE reviews ADD COLUMN is_anonymous boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE reviews SET is_anonymous=true,content=regexp_replace(content,'^\[ANON\]\s*','')
WHERE content LIKE '[ANON]%';
