//! A persistent web relay inside one release. Bounded calls run concurrently
//! and are correlated by gateway sequence, independent of completion order.
use anyhow::{Context, Result};
use ninoid_cloud::web_request::WebRequest;
use serde_json::{json, Value};
use std::io::{BufRead, Read};
use tokio::task::JoinSet;

pub fn web() -> Result<()> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async{
        let (tx,mut rx)=tokio::sync::mpsc::channel::<Value>(32);
        std::thread::spawn(move||{
            let mut input=std::io::stdin().lock();
            loop{
                let mut line=vec![];
                if input.by_ref().take(180001).read_until(b'\n',&mut line).is_err()||!line.ends_with(b"\n"){break;}
                let Ok(msg)=serde_json::from_slice(&line)else{break;};
                if tx.blocking_send(msg).is_err(){break;}
            }
        });
        let mut tasks=JoinSet::new();
        loop {
            tokio::select!{
                result=tasks.join_next(), if !tasks.is_empty()=>{result.context("response")??;},
                msg=rx.recv(), if tasks.len()<24=>{
                    let Some(msg)=msg else{break};
                    tasks.spawn(async move{
                        let id=&msg["id"];
                        let r=match serde_json::from_value::<WebRequest>(msg["request"].clone()){
                            Ok(request)=>request.local().await.ok(),
                            Err(_)=>None,
                        };
                        println!("{}",json!({"id":id,"response":r}));
                    });
                }
            }
        }
        Ok::<_,anyhow::Error>(())
    })
}
