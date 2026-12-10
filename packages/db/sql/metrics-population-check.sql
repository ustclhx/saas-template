-- 升级核验：metrics-population-check（指标版本 4）
with x as (
  select id, created_at from "user"
  where test_account or (coalesce(role, '') like '%admin%' and 'admin' = any(
    select btrim(r, E' \t\n\x0b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
    from unnest(string_to_array(role, ',')) r))
), bounds as (
  select (now() at time zone 'UTC')::date - 1 as last,
    (select min(created_at at time zone 'UTC')::date from "user") as first_user
), expected as (
  -- 还没有用户的站不生成日期，结果全为 0
  select g::date as day,
    md5(coalesce((select string_agg(x.id::text, ',' order by x.id) from x
      where x.created_at < (g::date + 1)::timestamp at time zone 'UTC'), '')) as digest
  from bounds b, generate_series(greatest(b.last - 89, b.first_user), b.last, interval '1 day') g
  where b.first_user is not null
)
select count(*) as total,
  count(*) filter (where m.day is null) as missing,
  count(*) filter (where m.day is not null
    and (m.metrics_version < 4 or m.population_digest is distinct from e.digest)) as stale,
  string_agg(e.day::text, ' ' order by e.day) filter (where m.day is null) as missing_days,
  string_agg(e.day::text, ' ' order by e.day) filter (where m.day is not null
    and (m.metrics_version < 4 or m.population_digest is distinct from e.digest)) as stale_days
from expected e left join metrics_daily m on m.day = e.day;
