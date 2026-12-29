-- Operator estimate, never a charge. A node-second is split in proportion to
-- reserved mCPU. Compute shares before selecting a tenant or project so the
-- same interval is never fully allocated to multiple scopes.
CREATE OR REPLACE FUNCTION compute.product_usage(filter_tenant text, filter_project text, price numeric, filter_kind text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,compute,pg_temp AS $$
WITH occupied AS MATERIALIZED (
  SELECT i.node, i.computer, i.generation, c.tenant, c.project, c.runtime, c.class AS kind, c.cpu, i.started AS lo,
         least(i.stopped,statement_timestamp()) AS hi
    FROM intervals i JOIN computers c ON i.computer=c.id
    WHERE i.started<least(i.stopped,statement_timestamp())
), edges AS (
  SELECT node, timepoint, sum(delta) AS change
    FROM (SELECT node,lo timepoint,cpu delta FROM occupied
          UNION ALL SELECT node,hi,-cpu FROM occupied) s
   GROUP BY node,timepoint
), segments AS (
  SELECT node,timepoint,extract(epoch FROM lead(timepoint) OVER w - timepoint) AS seconds,
         sum(change) OVER w AS active
    FROM edges WINDOW w AS (PARTITION BY node ORDER BY timepoint)
), integral AS MATERIALIZED (
  -- Prefix integral of 1 / reserved mCPU. Two lookups per interval avoid
  -- scanning all overlapping intervals for every time slice.
  SELECT node, timepoint,
    coalesce(sum(seconds::numeric(50,32) / nullif(active,0)) OVER (
      PARTITION BY node ORDER BY timepoint ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS units
    FROM segments
), raw_shares AS (
  SELECT o.tenant,o.project,o.runtime,o.kind,o.hi,o.computer,o.generation,
         extract(epoch FROM o.hi-o.lo) AS reserved,o.cpu*(b.units-a.units) AS share
    FROM occupied o
    JOIN integral a ON a.node=o.node AND a.timepoint=o.lo
    JOIN integral b ON b.node=o.node AND b.timepoint=o.hi
), cumulative AS (
  -- Close-order prefix. A later interval cannot shift the rounding boundary
  -- of an already closed one. Computer + generation break equal-time ties.
  SELECT *,sum(share) OVER (ORDER BY hi,computer,generation) AS running_total FROM raw_shares
), endpoints AS (
  -- Remove numeric division noise far below the timestamp resolution before
  -- rounding the endpoints. Keep sub-microsecond weighted shares internally.
  SELECT tenant,project,runtime,kind,reserved,round(running_total,18) AS high,
         round(running_total-share,18) AS low FROM cumulative
), shares AS (
  SELECT tenant,project,runtime,kind,round(sum(reserved),3) AS reserved_seconds,
         sum(round(high,3)-round(low,3)) AS allocated_node_seconds,
         sum(round(high*price/3600,6)-round(low*price/3600,6)) AS allocated_cost
    FROM endpoints
   WHERE (filter_tenant IS NULL OR tenant=filter_tenant) AND (filter_project IS NULL OR project=filter_project)
     AND (filter_kind IS NULL OR kind=filter_kind)
   GROUP BY tenant,project,runtime,kind
), selected AS (
  SELECT node,tstzrange(lo,hi,'[)') AS span FROM occupied
   WHERE (filter_tenant IS NULL OR tenant=filter_tenant) AND (filter_project IS NULL OR project=filter_project) AND (filter_kind IS NULL OR kind=filter_kind)
), combined AS (
  SELECT node,unnest(range_agg(span)) AS span FROM selected GROUP BY node
), busy AS (
  SELECT coalesce(sum(extract(epoch FROM upper(span)-lower(span))),0) AS seconds FROM combined
), work AS (
  SELECT j.tenant,j.project,c.runtime,c.class AS kind,count(*) total,count(*) FILTER(WHERE j.state='succeeded') succeeded,
    count(*) FILTER(WHERE j.state='cancelled') cancelled,count(*) FILTER(WHERE j.state='unknown') unknown,
    count(*) FILTER(WHERE j.state='failed') failed,count(*) FILTER(WHERE j.state='expired') expired,
    count(j.cpu_us) measured,sum(j.cpu_us) cpu_us,max(j.peak_bytes) peak_bytes,
    round(sum(extract(epoch FROM j.finished-j.started)),3) service_seconds,
    round((percentile_disc(.95) WITHIN GROUP(ORDER BY extract(epoch FROM j.started-j.created)*1000))::numeric) wait_p95_ms
   FROM jobs j JOIN computers c ON c.id=j.computer
   WHERE (filter_tenant IS NULL OR j.tenant=filter_tenant) AND (filter_project IS NULL OR j.project=filter_project) AND (filter_kind IS NULL OR c.class=filter_kind)
   GROUP BY j.tenant,j.project,c.runtime,c.class
), rows AS (
  SELECT tenant,project,runtime,kind,coalesce(total,0) total,coalesce(succeeded,0) succeeded,
    coalesce(cancelled,0) cancelled,coalesce(unknown,0) unknown,coalesce(failed,0) failed,coalesce(expired,0) expired,
    coalesce(measured,0) measured,cpu_us,peak_bytes,service_seconds,wait_p95_ms,
    coalesce(reserved_seconds,0) reserved_seconds,coalesce(allocated_node_seconds,0) allocated_node_seconds,
    CASE WHEN price IS NOT NULL THEN coalesce(allocated_cost,0) END allocated_cost
   FROM work FULL JOIN shares USING(tenant,project,runtime,kind)
)
SELECT jsonb_build_object(
  'items',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY tenant,project,runtime,kind) FROM rows r),'[]'),
  'reservedSeconds',(SELECT coalesce(round(sum(extract(epoch FROM upper(span)-lower(span))),3),0) FROM selected),
  'busyNodeSeconds',round(seconds,3),'busyNodeCost',round(seconds*price/3600,6),
  'allocatedNodeSeconds',(SELECT coalesce(sum(allocated_node_seconds),0) FROM shares),
  'allocatedCost',CASE WHEN price IS NOT NULL THEN (SELECT coalesce(sum(allocated_cost),0) FROM shares) END,
  'allocationBasis','reserved_mcpu','hourlyPrice',price
) FROM busy
$$;
