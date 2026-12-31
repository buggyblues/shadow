// Plain PostgreSQL transport requires a local socket or a separately authenticated tunnel.
pub(crate) fn local_ledger(config: &tokio_postgres::Config) -> bool {
    config.get_hostaddrs().is_empty()
        && matches!(config.get_hosts(), [host] if match host {
            tokio_postgres::config::Host::Unix(path) => path.is_absolute(),
            tokio_postgres::config::Host::Tcp(h) => h.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
        })
}
