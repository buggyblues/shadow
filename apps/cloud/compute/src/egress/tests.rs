use super::{
    guest,
    policy::{authority, Policy},
    relay::{self, Budget},
};
use std::{net::IpAddr, time::Duration};
use tokio::{
    io::{duplex, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_rustls::rustls::{self, ClientConfig, ClientConnection, RootCertStore};

fn policy() -> Policy {
    Policy::parse(r#"{"bytes":1048576,"denyCidrs":["1.2.3.4/32","4.5.6.2/24"],"denyDomains":["admin.example.org"]}"#).unwrap()
}

#[test]
fn explicit_scope_and_operator_exclusions() {
    for raw in [
        r#"{}"#,
        r#"{"bytes":100,"denyCidrs":[],"denyDomains":[]}"#,
        r#"{"bytes":0,"denyCidrs":["1.1.1.1/32"],"denyDomains":[]}"#,
        r#"{"bytes":1073741825,"denyCidrs":["1.1.1.1/32"],"denyDomains":[]}"#,
        r#"{"bytes":2,"denyCidrs":["::1/128"],"denyDomains":[]}"#,
        r#"{"bytes":2,"denyCidrs":["1.1.1.1/32"],"denyDomains":["*.com"]}"#,
    ] {
        assert!(Policy::parse(raw).is_err());
    }
    for host in [
        "admin.example.org",
        "api.admin.example.org",
        "localhost",
        "cloud.local",
        "metadata.google.internal",
        "foo.onion",
        "foo.invalid",
        "something.lan",
        "a.arpa",
    ] {
        assert!(!policy().allowed(host));
    }
    for host in [
        "example.org",
        "myadmin.example.org",
        "registry.npmjs.org",
        "xn--fsqu00a.xn--fiqs8s",
    ] {
        assert!(policy().allowed(host));
    }
}

#[test]
fn connect_is_only_a_dns_name_and_the_exact_https_port() {
    assert_eq!(
        authority(&"GitHub.com:443".parse().unwrap()).as_deref(),
        Some("github.com")
    );
    for host in [
        "example.com",
        "example.com:8443",
        "example.com:0443",
        "u@example.org:443",
        "123:443",
        "0x7f.0x0.0x0.0x1:443",
        "127.1:443",
        "127.0.0.1:443",
        "[::1]:443",
        "https://example.org:443/",
        "example.org.:443",
        "a..com:443",
        "-a.com:443",
        "a-.com:443",
        "%6cocalhost:443",
        "example.org:443/path",
        "foo.org:443?query",
    ] {
        assert!(
            host.parse().ok().and_then(|uri| authority(&uri)).is_none(),
            "{host}"
        );
    }
}

#[test]
fn all_answers_checked_before_selecting_a_numeric_v4_address() {
    let ips =
        |items: &[&str]| policy().addresses(items.iter().map(|v| v.parse::<IpAddr>().unwrap()));
    let good = "1.1.1.1";
    assert_eq!(ips(&[good, good, "2606:4700:4700::1111"]).unwrap().len(), 1);
    assert_eq!(ips(&["2606:4700:4700::1111"]), None);
    assert_eq!(ips(&[]), None);
    for ip in [
        "0.0.0.0",
        "10.0.0.1",
        "127.1.2.3",
        "169.254.169.254",
        "100.100.100.200",
        "100.127.255.255",
        "168.63.129.16",
        "172.17.0.2",
        "172.31.255.255",
        "192.168.1.1",
        "192.0.0.8",
        "192.0.2.7",
        "192.31.196.1",
        "192.52.193.1",
        "192.88.99.1",
        "192.175.48.1",
        "198.18.1.3",
        "198.51.100.28",
        "203.0.113.1",
        "224.0.0.1",
        "255.255.255.255",
        "1.2.3.4",
        "4.5.6.201",
        "::1",
        "::ffff:127.0.0.1",
        "64:ff9b::1234",
        "fd00::1",
        "fe80::1",
        "2001:db8::1",
        "2002:7f00:1::1",
        "3fff::1",
    ] {
        assert_eq!(ips(&[ip]), None, "{ip}");
        assert_eq!(ips(&[good, ip]), None, "{ip}");
        assert_eq!(ips(&[ip, good]), None, "{ip}");
    }
}

fn hello(host: &'static str) -> Vec<u8> {
    let config =
        ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(RootCertStore::empty())
            .with_no_client_auth();
    let mut tls = ClientConnection::new(config.into(), host.try_into().unwrap()).unwrap();
    let mut out = Vec::new();
    tls.write_tls(&mut out).unwrap();
    out
}

#[tokio::test]
async fn tls_identity_is_bound_before_dialing() {
    let bytes = hello("www.example.org");
    let (mut w, mut r) = duplex(11);
    let (read, write) = tokio::join!(
        async { relay::client_hello(&mut r, "www.example.org", &Budget::new(65536)).await },
        w.write_all(&bytes)
    );
    write.unwrap();
    assert_eq!(read.unwrap(), bytes);
    for b in [&bytes[..], b"plaintext", &bytes[..12], &hello("127.0.0.1")] {
        assert!(
            relay::client_hello(&mut &b[..], "other.example.org", &Budget::new(65536))
                .await
                .is_err()
        );
    }
    assert!(
        relay::client_hello(&mut &bytes[..], "www.example.org", &Budget::new(16))
            .await
            .is_err()
    );
}

#[tokio::test(start_paused = true)]
async fn burst_and_session_ceilings_are_per_computer() {
    let a = Budget::new(12);
    let b = Budget::new(12);
    for _ in 0..32 {
        assert!(a.admit());
    }
    assert!(!a.admit());
    assert!(b.admit());
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(a.admit());
    a.charge(10).unwrap();
    assert!(a.charge(3).is_err());
    assert!(!a.admit());
    assert!(b.admit() && b.charge(12).is_ok());
}

#[tokio::test]
async fn traffic_counts_both_directions_and_never_delivers_an_over_limit_chunk() {
    let (mut client, a) = duplex(64);
    let (mut server, b) = duplex(64);
    let copy = tokio::spawn(async move { relay::transfer(a, b, &Budget::new(10)).await });
    let mut buf = [0; 4];
    client.write_all(b"ping").await.unwrap();
    server.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"ping");
    server.write_all(b"pong").await.unwrap();
    client.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"pong");
    server.write_all(b"over").await.unwrap();
    assert!(copy.await.unwrap().is_err());
    assert_eq!(client.read(&mut buf).await.unwrap(), 0);
}

#[tokio::test(start_paused = true)]
async fn idle_tunnels_expire() {
    let (_a, x) = duplex(32);
    let (_b, y) = duplex(32);
    assert!(relay::transfer(x, y, &Budget::new(100)).await.is_err());
}

#[tokio::test]
async fn guest_and_relay_deny_without_network_and_drop_on_pipe_loss() {
    let (a, b) = duplex(16384);
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let outer = tokio::spawn(relay::serve(a, policy()));
    let inner = tokio::spawn(guest::serve(b, listener));
    for request in [
        "GET http://www.example.org/",
        "CONNECT 127.0.0.1:443",
        "CONNECT www.example.org:80",
        "CONNECT admin.example.org:443",
        "CONNECT foo.internal:443",
    ] {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream
            .write_all(format!("{request} HTTP/1.1\r\nHost: ignored\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = [0; 12];
        timeout(Duration::from_secs(2), stream.read_exact(&mut out))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&out, b"HTTP/1.1 403", "{request}");
    }
    outer.abort();
    let _ = timeout(Duration::from_secs(2), inner)
        .await
        .expect("listener survived the relay");
    assert!(TcpStream::connect(addr).await.is_err());
}
