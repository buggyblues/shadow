//! Accept only terminal provider usage, never estimates from the client or
//! intermediate stream deltas. A missing receipt keeps its budget hold.
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tokens {
    pub input: i32,
    pub output: i32,
    pub limited: bool,
}

fn count(value: &Value) -> Option<i32> {
    value.as_u64()?.try_into().ok()
}

fn receipt(value: &Value, chat: bool, max: i32) -> Option<Tokens> {
    if !value["error"].is_null() {
        return None;
    }
    let limited = !chat
        && value["status"] == "incomplete"
        && value["incomplete_details"]["reason"] == "max_output_tokens";
    let u = &value["usage"];
    let (input, output) = if chat {
        (count(&u["prompt_tokens"])?, count(&u["completion_tokens"])?)
    } else {
        if !limited && value["status"] != "completed" {
            return None;
        }
        (count(&u["input_tokens"])?, count(&u["output_tokens"])?)
    };
    let total = input.checked_add(output)?;
    if total > max || total == 0 || count(&u["total_tokens"])? != total {
        return None;
    }
    Some(Tokens {
        input,
        output,
        limited,
    })
}

fn openai(data: &[u8], stream: bool, chat: bool, max: i32) -> Option<Tokens> {
    if !stream {
        return receipt(&serde_json::from_slice(data).ok()?, chat, max);
    }
    let mut bill = None;
    let mut done = false;
    for line in std::str::from_utf8(data).ok()?.lines() {
        let Some(raw) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if done {
            return None;
        }
        if raw == "[DONE]" {
            done = true;
            continue;
        }
        let event: Value = serde_json::from_str(raw).ok()?;
        if !event["error"].is_null()
            || matches!(event["type"].as_str(), Some("error" | "response.failed"))
        {
            return None;
        }
        let terminal = if chat {
            if event["usage"].is_null() {
                continue;
            }
            &event
        } else {
            match event["type"].as_str() {
                Some("response.completed") if event["response"]["status"] == "completed" => {}
                Some("response.incomplete") if event["response"]["status"] == "incomplete" => {}
                Some("response.completed" | "response.incomplete") => return None,
                _ => continue,
            }
            &event["response"]
        };
        if bill.is_some() {
            return None;
        }
        bill = Some(receipt(terminal, chat, max)?);
    }
    if chat && !done {
        return None;
    }
    bill
}

fn optional_count(v: &Value, k: &str) -> Option<i32> {
    v.get(k).map_or(Some(0), count)
}

fn anthropic_input(usage: &Value) -> Option<i32> {
    count(&usage["input_tokens"])?
        .checked_add(optional_count(usage, "cache_creation_input_tokens")?)?
        .checked_add(optional_count(usage, "cache_read_input_tokens")?)
}

fn anthropic_end(input: i32, output: &Value, reason: &Value) -> Option<Tokens> {
    let limited = match reason.as_str()? {
        "max_tokens" => true,
        "end_turn" | "stop_sequence" | "tool_use" | "refusal" => false,
        _ => return None,
    };
    Some(Tokens {
        input,
        output: count(output)?,
        limited,
    })
}

fn gemini(v: &Value) -> Option<Tokens> {
    let limited = match v["candidates"][0]["finishReason"].as_str()? {
        "STOP" => false,
        "MAX_TOKENS" => true,
        _ => return None,
    };
    let u = &v["usageMetadata"];
    let input = count(&u["promptTokenCount"])?;
    let output = optional_count(u, "candidatesTokenCount")?
        .checked_add(optional_count(u, "thoughtsTokenCount")?)?;
    if count(&u["totalTokenCount"])? != input.checked_add(output)? {
        return None;
    }
    Some(Tokens {
        input,
        output,
        limited,
    })
}

pub fn parse(data: &[u8], stream: bool, path: &str, max: i32) -> Option<Tokens> {
    if matches!(path, "/v1/responses" | "/v1/chat/completions") {
        return openai(data, stream, path == "/v1/chat/completions", max);
    }
    let messages = path.starts_with("/v1/messages");
    let tokens = if !stream {
        let v: Value = serde_json::from_slice(data).ok()?;
        if !v["error"].is_null() {
            return None;
        }
        if messages {
            let u = &v["usage"];
            anthropic_end(anthropic_input(u)?, &u["output_tokens"], &v["stop_reason"])?
        } else {
            gemini(&v)?
        }
    } else {
        let mut input = None;
        let mut bill = None;
        let mut done = false;
        for line in std::str::from_utf8(data).ok()?.lines() {
            let Some(raw) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            let v: Value = serde_json::from_str(raw).ok()?;
            if done || !v["error"].is_null() {
                return None;
            }
            if !messages {
                if v["candidates"][0]["finishReason"].is_string() {
                    bill = Some(gemini(&v)?);
                    done = true;
                }
                continue;
            }
            match v["type"].as_str()? {
                "message_start" if input.is_none() => {
                    input = Some(anthropic_input(&v["message"]["usage"])?)
                }
                "message_delta" if bill.is_none() => {
                    bill = Some(anthropic_end(
                        input?,
                        &v["usage"]["output_tokens"],
                        &v["delta"]["stop_reason"],
                    )?);
                }
                "message_stop" if bill.is_some() => done = true,
                "ping" => (),
                "content_block_start" | "content_block_delta" | "content_block_stop"
                    if input.is_some() && bill.is_none() =>
                {
                    ()
                }
                _ => return None,
            }
        }
        if !done {
            return None;
        }
        bill?
    };
    (1..=max)
        .contains(&tokens.input.checked_add(tokens.output)?)
        .then_some(tokens)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_receipts_require_complete_consistent_usage() {
        let msg = "/v1/messages";
        let start = r#"data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":1}}}"#;
        let delta = r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}"#;
        let end = r#"data: {"type":"message_stop"}"#;
        let text = format!("{start}\n{delta}\n{end}\n");
        assert_eq!(
            parse(text.as_bytes(), true, msg, 8),
            Some(Tokens {
                input: 4,
                output: 4,
                limited: false
            })
        );
        for truncated in [
            format!("{start}\n{delta}"),
            format!("{text}{end}"),
            format!("{delta}\n{end}"),
        ] {
            assert_eq!(parse(truncated.as_bytes(), true, msg, 10), None);
        }
        assert!(parse(text.as_bytes(), true, msg, 7).is_none());
        let finish = r#"{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":3,"thoughtsTokenCount":1,"totalTokenCount":6}}"#;
        let url = "/v1beta/models/m:generateContent";
        assert_eq!(
            parse(finish.as_bytes(), false, url, 6),
            Some(Tokens {
                input: 2,
                output: 4,
                limited: false
            })
        );
        let stream = format!("data: {finish}\n");
        assert_eq!(
            parse(stream.as_bytes(), true, url, 6),
            parse(finish.as_bytes(), false, url, 6)
        );
        assert!(parse(finish.replace(":6", ":7").as_bytes(), false, url, 7).is_none());
        assert!(parse(finish.replace(":1", ":-1").as_bytes(), false, url, 7).is_none());
    }

    #[test]
    fn charge_one_final_receipt_only() {
        let usage = r#"{"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}"#;
        let message = format!("data: {usage}\r\n\r\ndata: [DONE]\n\n");
        assert_eq!(
            openai(message.as_bytes(), true, true, 7),
            Some(Tokens {
                input: 5,
                output: 2,
                limited: false
            })
        );
        assert_eq!(openai(message.as_bytes(), true, true, 6), None);
        assert_eq!(
            openai(format!("data: {usage}\n").as_bytes(), true, true, 20),
            None
        );
        assert_eq!(
            openai(
                format!("data: {usage}\n{message}").as_bytes(),
                true,
                true,
                20
            ),
            None
        );
        assert_eq!(
            openai(usage.replace(":7", ":4").as_bytes(), false, true, 10),
            None
        );
        assert_eq!(
            openai(usage.replace(":5", ":-5").as_bytes(), false, true, 10),
            None
        );
    }
    #[test]
    fn completed_responses_only() {
        let raw = r#"data: {"type":"response.created"}
data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":6,"output_tokens":1,"total_tokens":7}}}
"#;
        assert_eq!(
            openai(raw.as_bytes(), true, false, 32),
            Some(Tokens {
                input: 6,
                output: 1,
                limited: false
            })
        );
        assert_eq!(
            openai(
                raw.replace("completed", "failed").as_bytes(),
                true,
                false,
                32
            ),
            None
        );
        assert_eq!(openai(b"data: [DONE]\n", true, false, 32), None);
    }
    #[test]
    fn only_an_explicit_token_limit_can_settle_partial_output() {
        let response = r#"{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":42,"output_tokens":2,"total_tokens":44}}"#;
        let raw = format!("data: {{\"type\":\"response.incomplete\",\"response\":{response}}}\n\n");
        let tokens = Some(Tokens {
            input: 42,
            output: 2,
            limited: true,
        });
        assert_eq!(openai(response.as_bytes(), false, false, 50), tokens);
        assert_eq!(openai(raw.as_bytes(), true, false, 50), tokens);
        assert_eq!(
            openai(
                raw.replace("max_output_tokens", "content_filter")
                    .as_bytes(),
                true,
                false,
                50
            ),
            None
        );
        assert_eq!(
            openai(
                raw.replace("response.incomplete", "response.completed")
                    .as_bytes(),
                true,
                false,
                50
            ),
            None
        );
        assert_eq!(
            openai(raw.replace("usage", "missing").as_bytes(), true, false, 50),
            None
        );
    }
}
