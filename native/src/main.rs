//! tsm's fast CLI client. A quick `tsm <command>` takes a few ms here instead
//! of Node's ~70 ms startup. It speaks tsm's socket protocol directly and
//! prints the same text as the Node CLI; anything it doesn't handle (attach,
//! bridge, terminal, events, update, …) is handed to the Node CLI unchanged.
use serde::Serialize;
use serde_json::{json, Value};
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::{Command, ExitCode};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/**
 * The node to run tsm with: TSM_NODE, else the node that installed this package (an npm
 * global install sits in <prefix>/lib/node_modules/tsm with node in <prefix>/bin/node;
 * on Windows <prefix>/node_modules/tsm with node.exe in <prefix>), else "node" on PATH.
 * A non-interactive ssh shell (tsm msg from another machine) often has no node on PATH:
 * before 0.5.45 that failed with a bare "No such file or directory".
 */
fn node_path(bin: &std::path::Path) -> std::path::PathBuf {
    if let Ok(n) = env::var("TSM_NODE") { return n.into(); }
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    // bin = <pkg>/bin/tsm.mjs; walk up from the package dir.
    let mut dir = bin.parent().and_then(|p| p.parent()).map(|p| p.to_path_buf());
    for _ in 0..4 {
        let Some(d) = dir else { break };
        for c in [d.join("bin").join(exe), d.join(exe)] { if c.is_file() { return c; } }
        dir = d.parent().map(|p| p.to_path_buf());
    }
    exe.into()
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(code) => code,
        Err(Fall::Node) => node(&args),
        Err(Fall::Msg(m)) => { eprintln!("tsm: {m}"); ExitCode::from(1) }
    }
}

enum Fall { Node, Msg(String) }

fn sock_path() -> Option<String> {
    if let Ok(s) = env::var("TSM_SOCKET") { return Some(s); }
    if let Ok(d) = env::var("TSM_DIR") { return Some(format!("{d}/tsm.sock")); }
    let home = env::var("HOME").ok()?;
    Some(format!("{home}/.tsm/tsm.sock"))
}

/// Node CLI's parse(): positionals in `pos`, flags by name, everything after `--` in `cmd`.
/// "-4" is a value, not a flag; flags in BOOL take no value; `--k=v` and `-k v` both work.
struct Opts { pos: Vec<String>, kv: std::collections::HashMap<String, Option<String>>, cmd: Option<Vec<String>> }
const BOOL: &[&str] = &["no-sound", "nested", "ansi", "no-snapshot", "i", "v", "takeover", "force", "json", "all", "no-enter", "no-focus", "help", "h", "detach", "d", "dry-run", "no-pane", "end", "hard", "when-idle", "self"];
fn parse(argv: &[String]) -> Opts {
    let mut o = Opts { pos: vec![], kv: Default::default(), cmd: None };
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--" { o.cmd = Some(argv[i + 1..].to_vec()); break; }
        let digit = a.strip_prefix('-').unwrap_or(a).chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false);
        let body = if digit { None } else { a.strip_prefix("--").or_else(|| a.strip_prefix('-')) };
        match body {
            Some(b) if !b.is_empty() && b.chars().next().map(|c| c.is_alphanumeric() || c == '_').unwrap_or(false) => {
                let (k, v) = match b.split_once('=') { Some((k, v)) => (k.to_string(), Some(v.to_string())), None => (b.to_string(), None) };
                if !k.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-') { o.pos.push(a.clone()); i += 1; continue; }
                if v.is_some() { o.kv.insert(k, v); }
                else if BOOL.contains(&k.as_str()) { o.kv.insert(k, Some("true".into())); }
                else { i += 1; o.kv.insert(k, argv.get(i).cloned()); }
            }
            _ => o.pos.push(a.clone()),
        }
        i += 1;
    }
    o
}
impl Opts {
    fn s(&self, k: &str) -> Option<String> { self.kv.get(k).cloned().flatten() }
    fn b(&self, k: &str) -> bool { self.kv.contains_key(k) }
    fn any(&self, ks: &[&str]) -> Option<String> { ks.iter().find_map(|k| self.s(k)) }
    fn p(&self, i: usize) -> Option<String> { self.pos.get(i).cloned() }
}
fn secs_ms(v: Option<String>) -> Result<Value, Fall> {
    match v { None => Ok(json!(0)), Some(s) => s.parse::<f64>().map(|n| json!((n * 1000.0) as i64)).map_err(|_| Fall::Msg("--timeout needs seconds".into())) }
}
fn put(p: &mut Value, k: &str, v: Option<String>) { if let Some(v) = v { p[k] = json!(v); } }

/// (method, params) for a quick command, or Fall::Node to let Node do it.
/// Only commands whose whole job is one socket call: no attach, no prompts, no local files.
fn plan(args: &[String]) -> Result<(String, Value), Fall> {
    let (cmd, rest) = match args.split_first() { Some((c, r)) => (c.as_str(), r), None => return Err(Fall::Node) };
    let o = parse(rest);
    if o.b("help") || o.b("h") { return Err(Fall::Node); }
    let need = |v: Option<String>, usage: &str| v.ok_or_else(|| Fall::Msg(usage.to_string()));
    match cmd {
        "ls" | "list" => Ok(("tsm.list".into(), json!({}))),
        "ping" => Ok(("tsm.ping".into(), json!({}))),
        "get" => Ok(("tsm.get".into(), json!({ "pane": need(o.p(0), "usage: tsm get <pane> [--json]")? }))),
        "capture" | "read" => {
            let mut p = json!({ "pane": need(o.p(0), "usage: tsm capture <pane> [--all | --lines N] [--ansi]")? });
            if let Some(n) = o.s("lines") { p["lines"] = json!(n.parse::<u32>().map_err(|_| Fall::Msg("--lines needs a number".into()))?); }
            if o.b("all") { p["all"] = json!(true); }
            if o.b("ansi") { p["ansi"] = json!(true); }
            Ok(("tsm.capture".into(), p))
        }
        "send" => {
            let pane = o.p(0);
            Ok(("tsm.send".into(), json!({ "pane": pane, "text": o.pos.iter().skip(1).cloned().collect::<Vec<_>>().join(" "), "enter": !o.b("no-enter") })))
        }
        "keys" | "send-keys" => {
            if o.pos.len() < 2 { return Err(Fall::Msg("usage: tsm keys <pane> <key>... (enter, esc, up, ctrl+c, ...)".into())); }
            Ok(("tsm.keys".into(), json!({ "pane": o.pos[0], "keys": o.pos[1..].to_vec() })))
        }
        "kill" => {
            let mut p = json!({ "pane": o.p(0), "self": o.b("self") });
            put(&mut p, "from", env::var("TSM_PANE").ok().filter(|s| !s.is_empty()));
            Ok(("tsm.kill".into(), p))
        }
        "rename" => Ok(("tsm.rename".into(), json!({ "pane": o.p(0), "name": o.pos.iter().skip(1).cloned().collect::<Vec<_>>().join(" ") }))),
        "wait" => {
            let mut p = json!({ "pane": o.p(0), "timeout": secs_ms(o.s("timeout"))? });
            if let Some(f) = o.s("for") { p["states"] = json!(f.split(',').collect::<Vec<_>>()); }
            Ok(("tsm.wait".into(), p))
        }
        "wait-output" => {
            let pane = need(o.p(0), "usage: tsm wait-output <pane> <regex> [--timeout s] [--all] [-i]")?;
            let pattern = need(o.p(1), "usage: tsm wait-output <pane> <regex> [--timeout s] [--all] [-i]")?;
            Ok(("tsm.waitOutput".into(), json!({ "pane": pane, "pattern": pattern, "flags": if o.b("i") { "i" } else { "" }, "all": o.b("all"), "timeout": secs_ms(o.s("timeout"))? })))
        }
        "new" => {
            // Attaches afterwards unless -d / --detach or stdin is not a terminal: Node does that.
            let detached = o.b("d") || o.b("detach") || !std::io::IsTerminal::is_terminal(&std::io::stdin());
            if !detached { return Err(Fall::Node); }
            let cwd = o.any(&["C", "cwd"]).or_else(|| env::current_dir().ok().map(|d| d.to_string_lossy().into_owned()));
            let mut p = json!({});
            if let Some(c) = &o.cmd { p["argv"] = json!(c); }
            put(&mut p, "cwd", cwd);
            put(&mut p, "name", o.any(&["n", "name"]));
            put(&mut p, "profile", o.any(&["P", "profile"]));
            put(&mut p, "prompt", o.any(&["p", "prompt"]));
            put(&mut p, "ws", o.any(&["w", "ws"]));
            put(&mut p, "from", env::var("TSM_PANE").ok().filter(|s| !s.is_empty()));
            Ok(("tsm.new".into(), p))
        }
        "split" => {
            let mut p = json!({ "dir": if o.b("v") { "v" } else { "h" }, "focus": false });
            put(&mut p, "pane", o.p(0));
            put(&mut p, "profile", o.s("P"));
            put(&mut p, "cwd", o.s("C"));
            put(&mut p, "name", o.s("n"));
            put(&mut p, "prompt", o.s("p"));
            put(&mut p, "target", o.s("with"));
            if let Some(c) = &o.cmd { p["argv"] = json!(c); }
            if let Some(r) = o.s("ratio") { p["ratio"] = json!(r.parse::<f64>().map_err(|_| Fall::Msg("--ratio needs a number".into()))?); }
            Ok(("tsm.split".into(), p))
        }
        _ => Err(Fall::Node),
    }
}

fn ago(ms: i64) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let s = ((now - ms) / 1000).max(0);
    if s < 60 { format!("{s}s") } else if s < 3600 { format!("{}m", s / 60) } else if s < 86400 { format!("{}h", s / 3600) } else { format!("{}d", s / 86400) }
}

fn pad(s: &str, n: usize, left: bool) -> String {
    // JS padEnd/padStart count UTF-16 units; for ASCII this is the same and
    // pane ids, states and times are ASCII.
    let len = s.chars().count();
    if len >= n { return s.to_string(); }
    let fill = " ".repeat(n - len);
    if left { format!("{fill}{s}") } else { format!("{s}{fill}") }
}

fn run(args: &[String]) -> Result<ExitCode, Fall> {
    if env::var("TSM_REMOTE").is_ok() { return Err(Fall::Node); }
    let (method, params) = plan(args)?;
    let path = sock_path().ok_or_else(|| Fall::Msg("no socket: set HOME or TSM_DIR".into()))?;
    let mut stream = UnixStream::connect(&path).map_err(|_| Fall::Node)?; // no server: let Node start it
    // wait / wait-output block until their own --timeout (0 = forever); the rest answer at once.
    let long = matches!(method.as_str(), "tsm.wait" | "tsm.waitOutput");
    let to = params.get("timeout").and_then(|t| t.as_i64()).unwrap_or(0);
    stream.set_read_timeout(if long { if to > 0 { Some(Duration::from_millis(to as u64 + 30_000)) } else { None } } else { Some(Duration::from_secs(30)) }).ok();
    let req = format!("{}\n", json!({ "id": 1, "method": method, "params": params }));
    stream.write_all(req.as_bytes()).map_err(|e| Fall::Msg(e.to_string()))?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(|e| Fall::Msg(e.to_string()))?;
    let v: Value = serde_json::from_str(&line).map_err(|e| Fall::Msg(format!("bad reply: {e}")))?;
    if let Some(err) = v.get("error") {
        let m = err.get("message").and_then(|m| m.as_str()).unwrap_or("error");
        return Err(Fall::Msg(m.to_string()));
    }
    let r = v.get("result").cloned().unwrap_or(Value::Null);
    Ok(render(&method, args, &r))
}

fn render(method: &str, args: &[String], r: &Value) -> ExitCode {
    match method {
        "tsm.list" => {
            let empty = vec![];
            let panes = r["panes"].as_array().unwrap_or(&empty);
            let wss = r["workspaces"].as_array().unwrap_or(&empty);
            if args.iter().any(|a| a == "--json") { println!("{}", json1(&Value::Array(panes.clone()))); return ExitCode::SUCCESS; }
            if panes.is_empty() { println!("no panes"); return ExitCode::SUCCESS; }
            let mut i = 0;
            for w in wss {
                let wp = w["panes"].as_array().map(|a| a.len()).unwrap_or(0);
                if wp == 0 { continue; }
                let wid = w["id"].as_str().unwrap_or("");
                println!("{} {}  ({})", pad(wid, 4, false), w["name"].as_str().unwrap_or(""), w["state"].as_str().unwrap_or(""));
                let wid = wid.to_string();
                for p in panes.iter().filter(|p| p["ws"].as_str() == Some(wid.as_str())) {
                    i += 1;
                    let state = p["state"].as_str().unwrap_or("");
                    let name = p["name"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string())
                        .or_else(|| p["first"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string()))
                        .or_else(|| p["argv"].as_array().map(|a| a.iter().map(|x| x.as_str().unwrap_or("")).collect::<Vec<_>>().join(" ")))
                        .unwrap_or_default();
                    let sid: String = p["sessionId"].as_str().unwrap_or("").chars().take(8).collect();
                    let cwd = p["cwd"].as_str().unwrap_or("");
                    let base = Path::new(cwd).file_name().and_then(|s| s.to_str()).unwrap_or(cwd);
                    let name60: String = name.chars().take(60).collect();
                    let msg = if state == "blocked" { p["msg"].as_str().filter(|m| !m.is_empty()).map(|m| format!("  ! {m}")).unwrap_or_default() } else { String::new() };
                    println!("  {} {} {} {} {}  {}  {}{}", pad(&i.to_string(), 2, true), pad(p["id"].as_str().unwrap_or(""), 4, false), pad(state, 8, false), pad(&sid, 8, false), pad(&ago(p["activity"].as_i64().unwrap_or(0)), 4, true), base, name60, msg);
                }
            }
            ExitCode::SUCCESS
        }
        "tsm.get" => {
            let p = r.get("pane").cloned().unwrap_or(Value::Null);
            if args.iter().any(|a| a == "--json") { println!("{}", json1(&p)); return ExitCode::SUCCESS; }
            println!("{} {} {} {}{}  {}  {}  {}  {}", p["id"].as_str().unwrap_or(""), p["ws"].as_str().unwrap_or(""), p["state"].as_str().unwrap_or(""), "", "", "", p["agent"].as_str().unwrap_or("-"), p["sessionId"].as_str().unwrap_or("-"), p["cwd"].as_str().unwrap_or(""));
            ExitCode::SUCCESS
        }
        "tsm.capture" => { println!("{}", r["text"].as_str().unwrap_or("")); ExitCode::SUCCESS }
        "tsm.send" | "tsm.keys" | "tsm.kill" | "tsm.rename" => ExitCode::SUCCESS,
        "tsm.new" | "tsm.split" => { println!("{}", r["pane"]["id"].as_str().unwrap_or("")); ExitCode::SUCCESS }
        "tsm.wait" => {
            let state = r["state"].as_str().unwrap_or("");
            let timeout = r["timeout"].as_bool().unwrap_or(false);
            let msg = r["msg"].as_str().filter(|m| !m.is_empty()).map(|m| format!(": {m}")).unwrap_or_default();
            println!("{}{}", if timeout { format!("timeout (still {state})") } else { state.to_string() }, msg);
            ExitCode::from(if timeout { 124 } else if state == "blocked" { 2 } else if state == "exited" || state == "gone" { 1 } else { 0 })
        }
        "tsm.waitOutput" => {
            if r["matched"].as_bool().unwrap_or(false) { println!("{}", r["match"].as_str().unwrap_or("")); return ExitCode::SUCCESS; }
            let state = r["state"].as_str().unwrap_or("");
            let timeout = r["timeout"].as_bool().unwrap_or(false);
            eprintln!("{}", if timeout { format!("timeout (state {state})") } else { format!("pane {state}") });
            ExitCode::from(if timeout { 124 } else { 1 })
        }
        _ => { println!("{}", serde_json::to_string_pretty(r).unwrap_or_default()); ExitCode::SUCCESS }
    }
}

/// JSON like Node's JSON.stringify(v, null, 1): one-space indent, key order kept.
fn json1(v: &Value) -> String {
    let mut out = Vec::new();
    let f = serde_json::ser::PrettyFormatter::with_indent(b" ");
    let mut ser = serde_json::Serializer::with_formatter(&mut out, f);
    Serialize::serialize(v, &mut ser).ok();
    String::from_utf8(out).unwrap_or_default()
}

fn node(args: &[String]) -> ExitCode {
    // The Node CLI sits at <pkg>/bin/tsm.mjs; the binary is at <pkg>/native/bin/
    // (installed) or <pkg>/native/target/release/ (checkout). Walk up for it.
    let mut found = None;
    let exe = env::current_exe().ok().map(|e| std::fs::canonicalize(&e).unwrap_or(e));
    if let Some(exe) = exe {
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        while let Some(d) = dir {
            let c = d.join("bin").join("tsm.mjs");
            if c.exists() { found = Some(c); break; }
            dir = d.parent().map(|p| p.to_path_buf());
        }
    }
    let Some(bin) = found else { eprintln!("tsm: cannot find bin/tsm.mjs next to this binary"); return ExitCode::from(1); };
    let node = node_path(&bin);
    match Command::new(&node).arg(&bin).args(args).status() {
        Ok(s) if s.success() => ExitCode::SUCCESS,
        Ok(s) => ExitCode::from(s.code().unwrap_or(1) as u8),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            eprintln!("tsm: node not found ({}): not on PATH here (e.g. a non-interactive ssh shell). Set TSM_NODE=/path/to/node, or put node on PATH for this shell", node.display());
            ExitCode::from(127)
        }
        Err(e) => { eprintln!("tsm: running {}: {e}", node.display()); ExitCode::from(1) }
    }
}
