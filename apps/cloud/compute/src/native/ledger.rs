//! Lease-scoped authorization and once-only metering. The privileged
//! database procedures accept no account, Bot or price supplied by a client.
use crate::usage::Tokens;
use hyper::HeaderMap;
use ring::hmac;
use tokio_postgres::Client;

pub struct Proof {
    hash: String,
    operation: String,
    claim: String,
    epoch: i32,
    request: String,
}

pub enum Receipt {
    Settled(Tokens),
    Rejected,
    Unknown,
}

pub fn hex_key(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut key = [0; 32];
    for (i, target) in key.iter_mut().enumerate() {
        *target = u8::from_str_radix(&value[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(key)
}

fn one<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    let mut values = h.get_all(k).iter();
    let v = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(v)
}

fn id(value: &str) -> Option<String> {
    (!value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)))
    .then(|| value.to_owned())
}

impl Proof {
    pub fn verify(h: &HeaderMap, key: &hmac::Key, model: &str) -> Option<Self> {
        let (hash, mac) = one(h, "authorization")?
            .strip_prefix("Bearer nm1_")?
            .split_once('_')?;
        hex_key(hash)?;
        hmac::verify(
            key,
            format!("ninoid-native-v1/{hash}/{model}").as_bytes(),
            &hex_key(mac)?,
        )
        .ok()?;
        let epoch = one(h, "x-ninoid-generation")?
            .parse::<i32>()
            .ok()
            .filter(|v| *v > 0)?;
        let request = one(h, "x-ninoid-request")?;
        if request.len() != 36
            || !request.bytes().enumerate().all(|(i, b)| {
                if [8, 13, 18, 23].contains(&i) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
        {
            return None;
        }
        Some(Self {
            hash: hash.into(),
            operation: id(one(h, "x-ninoid-turn")?)?,
            claim: id(one(h, "x-ninoid-claim")?)?,
            epoch,
            request: request.into(),
        })
    }
    pub async fn reserve(&self, db: &Client, model: &str) -> Option<i32> {
        let r = db
            .query_one(
                "select native_reserve_v1($1,$2,$3,$4,$5,$6)",
                &[
                    &self.hash,
                    &model,
                    &self.operation,
                    &self.claim,
                    &self.epoch,
                    &self.request,
                ],
            )
            .await
            .ok()?;
        r.try_get(0).ok()
    }
    pub async fn connection(
        &self,
        db: &Client,
        model: &str,
    ) -> Result<Option<tokio_postgres::Row>, tokio_postgres::Error> {
        db.query_opt(
            "select * from native_connection_v1($1,$2,$3,$4,$5,$6)",
            &[
                &self.hash,
                &model,
                &self.operation,
                &self.claim,
                &self.epoch,
                &self.request,
            ],
        )
        .await
    }

    pub async fn live(&self, db: &Client, model: &str) -> bool {
        db.query_one(
            "select native_claim_v1($1,$2,$3,$4,$5) is not null",
            &[
                &self.hash,
                &model,
                &self.operation,
                &self.claim,
                &self.epoch,
            ],
        )
        .await
        .is_ok_and(|r| r.get::<_, bool>(0))
    }
    pub async fn finish(&self, db: &Client, bill: Receipt) -> bool {
        let (state, input, output) = match bill {
            Receipt::Settled(v) => (
                if v.limited { "limited" } else { "settled" },
                Some(v.input),
                Some(v.output),
            ),
            Receipt::Rejected => ("rejected", None, None),
            Receipt::Unknown => ("unknown", None, None),
        };
        db.query_one(
            "select native_finish_v1($1,$2,$3,$4,$5,$6)",
            &[
                &self.request,
                &state,
                &input,
                &output,
                &self.hash,
                &self.claim,
            ],
        )
        .await
        .is_ok_and(|r| r.get::<_, bool>(0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verify_exact_lease_and_model() {
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[9u8; 32]);
        let hash = "a".repeat(64);
        let mac = hmac::sign(
            &key,
            format!("ninoid-native-v1/{hash}/openai/abc").as_bytes(),
        );
        let hex: String = mac.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        let mut h = HeaderMap::new();
        h.insert(
            "authorization",
            format!("Bearer nm1_{hash}_{hex}").parse().unwrap(),
        );
        h.insert("x-ninoid-turn", "turn-1".parse().unwrap());
        h.insert("x-ninoid-claim", "lease-1".parse().unwrap());
        h.insert("x-ninoid-generation", "2".parse().unwrap());
        h.insert(
            "x-ninoid-request",
            "0169abbc-21de-4a58-a4dd-51396a35f237".parse().unwrap(),
        );
        assert!(Proof::verify(&h, &key, "openai/abc").is_some());
        assert!(Proof::verify(&h, &key, "openai/other").is_none());
        h.append("x-ninoid-claim", "spoofed".parse().unwrap());
        assert!(Proof::verify(&h, &key, "openai/abc").is_none());
    }
}
