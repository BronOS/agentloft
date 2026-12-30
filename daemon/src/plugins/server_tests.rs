use super::*;
use futures_util::future::BoxFuture;
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Names(HashMap<String, Vec<IpAddr>>);
impl Lookup for Names {
    fn lookup(&self, host: String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> {
        let found = self.0.get(&host).cloned().ok_or_else(|| std::io::Error::other("no such name"));
        Box::pin(async move { found })
    }
}

fn names(list: &[(&str, &str)]) -> Names {
    Names(list.iter().map(|(n, ip)| (n.to_string(), vec![ip.parse().unwrap()])).collect())
}

/// A server that keeps what it was sent and answers `answer`.
async fn serving(answer: &'static str) -> (SocketAddr, Arc<Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let heard = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut got = String::new();
            let mut buf = [0; 4096];
            while !got.contains("\r\n\r\n") || got.starts_with("POST") && !got.ends_with('}') {
                match socket.read(&mut buf).await {
                    Ok(n) if n > 0 => got.push_str(&String::from_utf8_lossy(&buf[..n])),
                    _ => break,
                }
            }
            heard.lock().unwrap().push(got);
            let _ = socket.write_all(answer.as_bytes()).await;
        }
    });
    (at, seen)
}

const OK: &str = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}";

fn get(at: &str, path: &str) -> Ask {
    let address = address(at).unwrap();
    Ask { address, path: path.into(), post: None, bearer: None, max_bytes: None, own_ports: vec![] }
}

fn why(r: Result<Response, WireError>) -> String {
    r.expect_err("refused").reason.unwrap_or_default().to_string()
}

#[test]
fn an_address_is_one_origin_and_maybe_a_path() {
    for (typed, shown, origin) in [
        ("http://10.0.20.115:8080/v1/", "http://10.0.20.115:8080/v1", "http://10.0.20.115:8080"),
        (" http://Studio.local:8080 ", "http://studio.local:8080", "http://studio.local:8080"),
        ("https://models.example.org/api", "https://models.example.org/api", "https://models.example.org"),
        ("http://127.0.0.1:8000/v1", "http://127.0.0.1:8000/v1", "http://127.0.0.1:8000"),
        ("http://[fd12::1]:8080", "http://[fd12::1]:8080", "http://[fd12::1]:8080"),
    ] {
        let a = address(typed).unwrap();
        assert_eq!((a.shown().as_str(), a.origin().as_str()), (shown, origin), "{typed}");
        assert_eq!(address(&a.shown()).unwrap(), address(shown).unwrap(), "saved, it reads the same");
    }
    for typed in [
        "",
        "10.0.20.115:8080",
        "studio.local",
        "ftp://a.b",
        "file:///etc/passwd",
        "http://",
        "http://a:b@studio.local",
        "http://studio.local/?x=1",
        "http://studio.local/#x",
        "http://169.254.169.254/latest",
        "http://0.0.0.0:8080",
        "http://2852039166/",
        "http://224.0.0.1",
        "http://[::]:80",
        "http://[fe80::1]",
        "http://[::ffff:169.254.169.254]",
        "http://studio local",
        "http://studio.local/v1%2f..",
    ] {
        assert!(address(typed).is_err(), "{typed}");
    }
}

#[test]
fn a_path_never_leaves_the_saved_address() {
    let a = address("http://10.0.0.5:8080/v1").unwrap();
    assert_eq!(a.under("chat/completions").unwrap().as_str(), "http://10.0.0.5:8080/v1/chat/completions");
    assert_eq!(a.under("models?x=1").unwrap().as_str(), "http://10.0.0.5:8080/v1/models?x=1");
    for path in
        ["../admin", "a/../../admin", "%2e%2e/admin", "..\\admin", "a#b", "a b", "..%2Fadmin", "a%5c..", "%252e"]
    {
        assert!(a.under(path).is_none(), "{path}");
    }
    assert!(a.under("models?next=%2Fv1").is_some(), "a query holds what it likes");
    // What looks like another server is only a path of this one.
    for path in ["//evil.example/x", "http://evil.example/", "@evil.example", ":9/x"] {
        assert!(a.under(path).is_none_or(|u| u.origin() == a.0.origin()), "{path}");
    }
    let bare = address("http://10.0.0.5").unwrap();
    for path in [":9/x", "@evil.example", ".evil.example"] {
        assert!(bare.under(path).is_none_or(|u| u.origin() == bare.0.origin()), "{path}");
    }
}

#[tokio::test]
async fn what_is_sent_is_json_and_not_too_long() {
    let (at, seen) = serving(OK).await;
    let post = |body: String| Ask { post: Some(body), ..get(&format!("http://{at}/v1"), "x") };
    for body in ["{".to_string(), "a=1".into(), format!("\"{}\"", "a".repeat(SENT_MAX))] {
        assert_eq!(ask(&names(&[]), post(body)).await.expect_err("refused").code, ErrorCode::BadParams);
    }
    assert!(seen.lock().unwrap().is_empty());
}

/// A name with a dot at its end is looked up as it is: without it the system may try the network's own names too.
#[tokio::test]
async fn a_whole_name_stays_whole() {
    let (at, _) = serving(OK).await;
    let asked = get(&format!("http://studio.local.:{}/v1", at.port()), "x");
    assert_eq!(ask(&names(&[("studio.local.", "127.0.0.1")]), asked).await.unwrap().status, 200);
}

#[tokio::test]
async fn it_sends_json_and_one_key_to_that_server() {
    let (at, seen) = serving(OK).await;
    let ask_it = Ask {
        post: Some("{\"a\":1}".into()),
        bearer: Some("k3y".into()),
        ..get(&format!("http://studio.local:{}/v1", at.port()), "chat/completions")
    };
    let answer = ask(&names(&[("studio.local", "127.0.0.1")]), ask_it).await.unwrap();
    assert_eq!((answer.status, answer.kind.as_deref(), &answer.body[..]), (200, Some("application/json"), &b"{}"[..]));
    let sent = seen.lock().unwrap()[0].to_lowercase();
    assert!(sent.starts_with("post /v1/chat/completions http/1.1"), "{sent}");
    assert!(sent.contains(&format!("host: studio.local:{}", at.port())) && sent.contains("bearer k3y"), "{sent}");
    assert!(sent.ends_with("{\"a\":1}") && !sent.contains("cookie"), "{sent}");
}

#[tokio::test]
async fn a_redirect_is_an_answer_and_is_not_followed() {
    let (other, reached) = serving(OK).await;
    let answer = format!("HTTP/1.1 302 Found\r\nlocation: http://{other}/\r\ncontent-length: 0\r\n\r\n");
    let (at, _) = serving(Box::leak(answer.into_boxed_str())).await;
    assert_eq!(ask(&names(&[]), get(&format!("http://{at}"), "x")).await.unwrap().status, 302);
    assert!(reached.lock().unwrap().is_empty());
}

#[tokio::test]
async fn agentloft_s_own_ports_here_and_addresses_of_no_server_are_refused() {
    let (at, reached) = serving(OK).await;
    let own = |url: String| Ask { own_ports: vec![at.port()], ..get(&url, "x") };
    let lan =
        names(&[("me.local", "127.0.0.1"), ("cloud.local", "169.254.169.254"), ("mapped.local", "::ffff:127.0.0.1")]);
    for host in ["127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "me.local", "mapped.local", "2130706433"] {
        assert_eq!(why(ask(&lan, own(format!("http://{host}:{}", at.port()))).await), "ownPort", "{host}");
    }
    assert_eq!(why(ask(&lan, get("http://cloud.local", "x")).await), "notAServer");
    assert!(reached.lock().unwrap().is_empty());
    // Another port of this computer is a server like any.
    assert_eq!(ask(&lan, get(&format!("http://me.local:{}", at.port()), "x")).await.unwrap().status, 200);
}

#[tokio::test]
async fn an_answer_above_the_cap_is_refused_and_a_bad_key_is_not_sent() {
    let (at, reached) = serving(OK).await;
    let url = format!("http://{at}");
    assert_eq!(why(ask(&names(&[]), Ask { max_bytes: Some(1), ..get(&url, "x") }).await), "tooBig");
    let before = reached.lock().unwrap().len();
    let refused = ask(&names(&[]), Ask { bearer: Some("a\nb: c".into()), ..get(&url, "x") }).await;
    assert_eq!(why(refused), "badKey");
    assert_eq!(reached.lock().unwrap().len(), before);
}
