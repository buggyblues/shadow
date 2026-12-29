-- Images are always server-transcoded. No existing delivery can become a gallery image.
ALTER TABLE shop_files ADD COLUMN purpose varchar(12) NOT NULL DEFAULT 'delivery'
  CHECK (purpose IN ('delivery','image'));
--> statement-breakpoint
CREATE INDEX product_media_shop_image ON product_media USING hash(url) WHERE type = 'image';
