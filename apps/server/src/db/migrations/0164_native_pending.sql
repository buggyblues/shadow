-- Recover reservations by age without scanning settled history.
CREATE INDEX cloud_native_pending_by_age ON cloud_native_requests(started)
 WHERE outcome='pending';
