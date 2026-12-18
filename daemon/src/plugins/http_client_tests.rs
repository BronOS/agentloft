//! The HTTP client's tests, against small servers on this machine that the test knob lets count as public.

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::http::{HeaderMap, Method as HttpMethod, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::any;

use super::*;

/// A lookup table: each name answers its lists in turn (the last one again once they run out), and counts its calls.
#[derive(Default)]
struct Table {
    answers: Mutex<HashMap<String, Vec<Vec<IpAddr>>>>,
    calls: AtomicUsize,
}

impl Table {
    fn with(entries: &[(&str, &[&[&str]])]) -> Arc<Table> {
        let t = Table::default();
        for (name, lists) in entries {
            let lists = lists.iter().map(|l| l.iter().map(|a| a.parse().unwrap()).collect()).collect();
            t.answers.lock().unwrap().insert(name.to_string(), lists);
        }
        Arc::new(t)
    }
}

impl Lookup for Table {
    fn lookup(&self, host: String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut answers = self.answers.lock().unwrap();
        let out = match answers.get_mut(&host) {
            Some(lists) if lists.len() > 1 => Ok(lists.remove(0)),
            Some(lists) => Ok(lists[0].clone()),
            None => Err(std::io::Error::other("no such name")),
        };
        Box::pin(async move { out })
    }
}

/// What a server saw: method, path and headers of each request.
type Seen = Arc<Mutex<Vec<(String, String, HeaderMap)>>>;

/// A server on 127.0.0.1 whose routes `f` answers, recording every request.
async fn server(f: fn(&str, u16) -> axum::response::Response) -> (SocketAddr, Seen) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let seen: Seen = Arc::default();
    let s = seen.clone();
    let app = Router::new().fallback(any(move |method: HttpMethod, uri: axum::http::Uri, headers: HeaderMap| {
        let s = s.clone();
        async move {
            s.lock().unwrap().push((method.to_string(), uri.path().to_string(), headers));
            f(uri.path(), at.port())
        }
    }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (at, seen)
}

fn client(lookup: Arc<dyn Lookup>, allowed: &[SocketAddr]) -> HttpClient {
    HttpClient::new(lookup, allowed.iter().copied().collect())
}

fn get(url: &str) -> Request {
    Request {
        method: Method::Get,
        url: url.to_string(),
        limits: Limits { max_bytes: 1 << 20, deadline: Duration::from_secs(10), redirects: 3 },
        https_only: false,
    }
}

fn routes(path: &str, port: u16) -> axum::response::Response {
    match path {
        "/hello" => ([(header::CONTENT_TYPE, "text/plain")], "hello").into_response(),
        "/to-same-name" => {
            (StatusCode::FOUND, [(header::LOCATION, format!("http://a.test:{port}/end"))]).into_response()
        }
        "/end" => "end".into_response(),
        "/to-loopback" => (StatusCode::FOUND, [(header::LOCATION, "http://127.0.0.1:9/x".to_string())]).into_response(),
        "/to-localhost" => (StatusCode::FOUND, [(header::LOCATION, "http://localhost/x".to_string())]).into_response(),
        "/set" => {
            (StatusCode::FOUND, [(header::LOCATION, "/check".to_string()), (header::SET_COOKIE, "s=1".to_string())])
                .into_response()
        }
        "/check" => "checked".into_response(),
        "/loop" => (StatusCode::FOUND, [(header::LOCATION, "/loop".to_string())]).into_response(),
        "/big" => vec![b'x'; 2 << 20].into_response(),
        "/chunked" => {
            let chunks = (0..40).map(|_| Ok::<_, std::io::Error>(vec![b'y'; 64 * 1024]));
            axum::body::Body::from_stream(futures_util::stream::iter(chunks)).into_response()
        }
        "/form" => "token".into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn a_url_resolving_to_10_0_0_1_is_refused() {
    let table = Table::with(&[
        ("private.test", &[&["10.0.0.1"]]),
        ("mixed.test", &[&["93.184.216.34", "10.0.0.1"]]),
        ("v6.test", &[&["::ffff:127.0.0.1"]]),
    ]);
    let c = client(table, &[]);
    for url in ["http://private.test/", "https://mixed.test/", "http://v6.test/"] {
        assert_eq!(c.send(get(url)).await, Err(HttpRefusal::NotPublic), "{url}");
    }
    for url in [
        "http://127.0.0.1/",
        "http://2130706433/",
        "http://0x7f.1/",
        "http://[::1]/",
        "http://[::ffff:7f00:1]/",
        "http://169.254.169.254/latest/meta-data/",
        "http://[fd00:ec2::254]/",
    ] {
        assert_eq!(c.send(get(url)).await, Err(HttpRefusal::NotPublic), "{url}");
    }
    for url in
        ["http://localhost/", "http://printer/", "http://nas.local/", "http://git.internal/", "http://box.home.arpa/"]
    {
        assert_eq!(c.send(get(url)).await, Err(HttpRefusal::LocalName), "{url}");
    }
}

#[tokio::test]
async fn a_public_answer_is_fetched() {
    let (at, _) = server(routes).await;
    let c = client(Table::with(&[("a.test", &[&["127.0.0.1"]])]), &[at]);
    let r = c.send(get(&format!("http://a.test:{}/hello", at.port()))).await.unwrap();
    assert_eq!((r.status, r.kind.as_deref(), r.body.as_slice()), (200, Some("text/plain"), &b"hello"[..]));
    let r = c.send(get(&format!("http://{at}/hello"))).await.unwrap();
    assert_eq!(r.body, b"hello");
}

#[tokio::test]
async fn a_second_answer_is_not_used() {
    let (at, seen) = server(routes).await;
    let table = Table::with(&[("a.test", &[&["127.0.0.1"], &["10.0.0.1"]])]);
    let c = client(table.clone(), &[at]);
    let r = c.send(get(&format!("http://a.test:{}/to-same-name", at.port()))).await.unwrap();
    assert_eq!(r.body, b"end");
    assert_eq!(table.calls.load(Ordering::SeqCst), 1, "the redirect to the same name kept its first answer");
    assert_eq!(seen.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_redirect_to_loopback_is_refused() {
    let (at, seen) = server(routes).await;
    let c = client(Table::with(&[]), &[at]);
    assert_eq!(c.send(get(&format!("http://{at}/to-loopback"))).await, Err(HttpRefusal::NotPublic));
    assert_eq!(c.send(get(&format!("http://{at}/to-localhost"))).await, Err(HttpRefusal::LocalName));
    assert_eq!(seen.lock().unwrap().len(), 2, "nothing was sent past a refused redirect");
}

#[tokio::test]
async fn no_cookie_and_no_other_method() {
    let (at, seen) = server(routes).await;
    let c = client(Table::with(&[]), &[at]);
    assert_eq!(c.send(get(&format!("http://{at}/set"))).await.unwrap().body, b"checked");
    let seen = seen.lock().unwrap();
    let (method, path, headers) = &seen[1];
    assert_eq!((method.as_str(), path.as_str()), ("GET", "/check"));
    assert!(headers.get(header::COOKIE).is_none(), "the cookie set on the way was not sent back");
    assert_eq!(headers.get(header::ACCEPT_ENCODING).unwrap(), "identity");
    assert_eq!(headers.get(header::USER_AGENT).unwrap(), "agentloft");
    assert!(headers.get(header::AUTHORIZATION).is_none());
}

#[tokio::test]
async fn fetch_caps() {
    let (at, _) = server(routes).await;
    let c = client(Table::with(&[]), &[at]);
    let capped = |path: &str| Request {
        limits: Limits { max_bytes: 1 << 20, deadline: Duration::from_secs(10), redirects: 3 },
        ..get(&format!("http://{at}{path}"))
    };
    assert_eq!(c.send(capped("/big")).await, Err(HttpRefusal::TooBig), "a length above the cap");
    assert_eq!(c.send(capped("/chunked")).await, Err(HttpRefusal::TooBig), "a body that grows past it");
    assert_eq!(c.send(capped("/loop")).await, Err(HttpRefusal::Redirects));
    // A server that accepts and never answers: the request ends at its deadline.
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let quiet = silent.local_addr().unwrap();
    let held = tokio::spawn(async move {
        let mut open = Vec::new();
        while let Ok((s, _)) = silent.accept().await {
            open.push(s);
        }
    });
    let c = client(Table::with(&[]), &[quiet]);
    let r = Request {
        limits: Limits { max_bytes: 10, deadline: Duration::from_millis(300), redirects: 0 },
        ..get(&format!("http://{quiet}/"))
    };
    assert_eq!(c.send(r).await, Err(HttpRefusal::Timeout));
    held.abort();
}

#[tokio::test]
async fn only_http_and_https_with_no_credentials() {
    let c = client(Table::with(&[]), &[]);
    for (url, why) in [
        ("file:///etc/passwd", HttpRefusal::Scheme),
        ("ftp://example.com/", HttpRefusal::Scheme),
        ("javascript:alert(1)", HttpRefusal::Scheme),
        ("https://ann:pw@example.com/", HttpRefusal::Credentials),
        ("https://example.com/a b", HttpRefusal::BadUrl),
        ("https://example.com/\n", HttpRefusal::BadUrl),
        ("", HttpRefusal::BadUrl),
    ] {
        assert_eq!(c.send(get(url)).await, Err(why), "{url:?}");
    }
    let long = format!("https://example.com/{}", "x".repeat(URL_MAX));
    assert_eq!(c.send(get(&long)).await, Err(HttpRefusal::BadUrl));
    let https_only = Request { https_only: true, ..get("http://93.184.216.34/") };
    assert_eq!(c.send(https_only).await, Err(HttpRefusal::Scheme));
}

#[test]
fn a_redirect_never_goes_down_to_http() {
    let from = check_url("https://example.com/a").unwrap();
    assert_eq!(next_url(&from, "http://example.com/b"), Err(HttpRefusal::Downgrade));
    assert_eq!(next_url(&from, "/b").unwrap().as_str(), "https://example.com/b");
    assert_eq!(next_url(&from, "file:///etc/passwd"), Err(HttpRefusal::Scheme));
    let plain = check_url("http://example.com/a#frag").unwrap();
    assert_eq!(plain.as_str(), "http://example.com/a", "the fragment is dropped");
    assert_eq!(next_url(&plain, "https://example.com/b").unwrap().scheme(), "https");
}

#[tokio::test]
async fn a_form_post_is_sent_encoded_and_not_redirected() {
    let (at, seen) = server(routes).await;
    let c = client(Table::with(&[]), &[at]);
    let form =
        vec![("code".to_string(), "a b&c=d".to_string()), ("grant_type".to_string(), "authorization_code".to_string())];
    let r = Request { method: Method::PostForm(form.clone()), https_only: true, ..get(&format!("http://{at}/form")) };
    assert_eq!(c.send(r).await.unwrap().body, b"token", "the knob's address counts as https");
    assert_eq!(seen.lock().unwrap()[0].0, "POST");
    assert_eq!(form_body(&form), "code=a+b%26c%3Dd&grant_type=authorization_code");
    let r = Request { method: Method::PostForm(form), ..get(&format!("http://{at}/loop")) };
    assert_eq!(c.send(r).await.unwrap().status, 302, "a POST's redirect is answered, not followed");
}

/// A test daemon's `netNames` answers before any lookup, then the address is checked as any is: allowed, it reaches the
/// server; not allowed, it is `notPublic`; and a local name stays refused even when named.
#[tokio::test]
async fn a_test_name_reaches_its_server_only_where_allowed() {
    let (at, _) = server(routes).await;
    let names = |n: &str| [((n.to_string(), 80), at)].into_iter().collect();
    let lookup = Table::with(&[]);
    let allowed = client(lookup.clone(), &[at]).with_names(names("provider.test"));
    let r = allowed.send(get("http://provider.test/hello")).await.unwrap();
    assert_eq!(r.body, b"hello");
    assert_eq!(lookup.calls.load(Ordering::SeqCst), 0, "no lookup for a named server");
    let other_port = allowed.send(get("http://provider.test:8080/hello")).await;
    assert_eq!(other_port.unwrap_err(), HttpRefusal::Failed, "a name is for its own port only");
    let not_allowed = client(Table::with(&[]), &[]).with_names(names("provider.test"));
    assert_eq!(not_allowed.send(get("http://provider.test/hello")).await.unwrap_err(), HttpRefusal::NotPublic);
    let local = client(Table::with(&[]), &[at]).with_names(names("localhost"));
    assert_eq!(local.send(get("http://localhost/hello")).await.unwrap_err(), HttpRefusal::LocalName);
}
