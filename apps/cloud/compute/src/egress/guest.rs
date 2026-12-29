//! Inside the network-less guest. Only an authority travels in each control
//! request. The public side treats even this small request as untrusted.
use super::{policy::authority, reply, Body, HANDSHAKE, STREAMS, WINDOW};
use anyhow::Result;
use hyper::{
    body::Incoming, client::conn::http2, server::conn::http1, service::service_fn, Method, Request,
    Response, StatusCode,
};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use std::{convert::Infallible, sync::Arc};
use tokio::{
    io::{copy_bidirectional, AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::Semaphore,
    time::timeout,
};

async fn tunnel(
    mut req: Request<Incoming>,
    mut client: http2::SendRequest<Body>,
) -> Response<Body> {
    if req.method() != Method::CONNECT || authority(req.uri()).is_none() {
        return reply(StatusCode::FORBIDDEN);
    }
    let mut upstream = Request::new(Body::new());
    *upstream.method_mut() = Method::CONNECT;
    *upstream.uri_mut() = req.uri().clone();
    let Ok(Ok(mut res)) = timeout(HANDSHAKE + HANDSHAKE, async {
        client.ready().await?;
        client.send_request(upstream).await
    })
    .await
    else {
        return reply(StatusCode::BAD_GATEWAY);
    };
    if res.status() != StatusCode::OK {
        return reply(res.status());
    }
    let local = hyper::upgrade::on(&mut req);
    let remote = hyper::upgrade::on(&mut res);
    tokio::spawn(async move {
        if let Ok(Ok((a, b))) = timeout(HANDSHAKE, async { tokio::try_join!(local, remote) }).await
        {
            let _ = copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
        }
    });
    reply(StatusCode::OK)
}

pub async fn serve(
    wire: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    listener: TcpListener,
) -> Result<()> {
    let (client, connection) = http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(WINDOW)
        .initial_connection_window_size(STREAMS as u32 * WINDOW)
        .max_header_list_size(4096)
        .max_send_buf_size(WINDOW as usize)
        .handshake(TokioIo::new(wire))
        .await?;
    let mut transport = tokio::spawn(connection);
    let requests = Arc::new(Semaphore::new(STREAMS * 2));
    eprintln!("ready");
    loop {
        tokio::select! {
            result = &mut transport => { result??; return Ok(()) }
            next = listener.accept() => {
                let (socket, _) = next?;
                let Ok(permit) = requests.clone().try_acquire_owned() else { continue };
                let sender = client.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let service = service_fn(move |req| {
                        let tx = sender.clone();
                        async move { Ok::<_,Infallible>(tunnel(req, tx).await) }
                    });
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HANDSHAKE)
                        .max_buf_size(16 * 1024)
                        .max_headers(48)
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(socket), service)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }
}

pub async fn run(wire: impl AsyncRead + AsyncWrite + Unpin + Send + 'static) -> Result<()> {
    serve(wire, TcpListener::bind(("127.0.0.1", 3128)).await?).await
}
