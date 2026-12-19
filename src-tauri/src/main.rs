#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use url::Url;

type Reply = Result<Value, String>;
struct Rpc {
    input: Mutex<ChildStdin>,
    child: Mutex<Child>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Reply>>>,
    next: AtomicU64,
    origin: Mutex<Option<String>>,
    closing: AtomicBool,
}
impl Rpc {
    fn send(&self, message: &Value) -> Result<(), String> {
        let mut input = self.input.lock().map_err(|e| e.to_string())?;
        writeln!(input, "{}", message)
            .and_then(|_| input.flush())
            .map_err(|e| e.to_string())
    }
    fn call(&self, operation: &str, args: Value) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|e| e.to_string())?
            .insert(id, tx);
        if let Err(error) = self.send(&json!({"id":id,"method":operation,"args":args})) {
            self.pending.lock().ok().map(|mut p| p.remove(&id));
            return Err(error);
        }
        rx.recv()
            .map_err(|_| "The desktop service stopped.".to_string())?
    }
}
impl Drop for Rpc {
    fn drop(&mut self) {
        if let Ok(child) = self.child.get_mut() {
            let _ = child.kill();
        }
    }
}
struct Desktop(Arc<Rpc>);

fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

fn loopback(url: &Url) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
        && url.port().is_some()
}
fn studio_url_allowed(url: &Url, origin: &Mutex<Option<String>>) -> bool {
    loopback(url)
        && url.path() == "/studio/"
        && origin.lock().ok().and_then(|v| v.clone()).as_deref()
            == Some(url.origin().ascii_serialization().as_str())
}
fn launcher_url_allowed(url: &Url) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost")
        || matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"))
        && url.path() == "/launcher.html"
}
fn native(app: &AppHandle, rpc: &Arc<Rpc>, method: &str, data: &Value) -> Reply {
    match method {
        "pick" => {
            let dialog = FileDialog::new();
            let selected = match data["kind"].as_str() {
                Some("folder") => dialog.set_title("Choose a project folder").pick_folder(),
                Some("project" | "instance") => dialog
                    .set_title("Open UMB configuration")
                    .add_filter("YAML", &["yaml", "yml"])
                    .pick_file(),
                _ => return Err("Invalid workspace type.".into()),
            };
            Ok(selected
                .map(|p| json!(p.to_string_lossy()))
                .unwrap_or(Value::Null))
        }
        "confirm" => {
            let title = data["title"].as_str().unwrap_or("UMB Desktop");
            let message = data["message"].as_str().unwrap_or("Continue?");
            let detail = data["detail"].as_str().unwrap_or("");
            let result = MessageDialog::new()
                .set_level(MessageLevel::Warning)
                .set_title(title)
                .set_description(format!("{message}\n\n{detail}"))
                .set_buttons(MessageButtons::YesNo)
                .show();
            Ok(json!(result == MessageDialogResult::Yes))
        }
        "navigate" => {
            let url = Url::parse(data["url"].as_str().ok_or("Missing Studio URL.")?)
                .map_err(|e| e.to_string())?;
            if !loopback(&url) || url.path() != "/studio/" {
                return Err("Invalid Studio URL.".into());
            }
            *rpc.origin.lock().map_err(|e| e.to_string())? =
                Some(url.origin().ascii_serialization());
            let studio = if let Some(window) = app.get_webview_window("studio") {
                window.navigate(url).map_err(|e| e.to_string())?;
                window
            } else {
                let state = Arc::clone(rpc);
                WebviewWindowBuilder::new(app, "studio", WebviewUrl::External(url))
                    .title("UMB Studio")
                    .inner_size(1280.0, 850.0)
                    .min_inner_size(850.0, 600.0)
                    .on_navigation(move |url| studio_url_allowed(url, &state.origin))
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .build()
                    .map_err(|e| e.to_string())?
            };
            studio.show().map_err(|e| e.to_string())?;
            let _ = studio.set_focus();
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.hide();
            }
            Ok(json!(true))
        }
        "home" => {
            if let Some(studio) = app.get_webview_window("studio") {
                let _ = studio.hide();
            }
            *rpc.origin.lock().map_err(|e| e.to_string())? = None;
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
            Ok(json!(true))
        }
        "clipboard" => {
            let text = data["text"].as_str().ok_or("Missing clipboard text.")?;
            app.clipboard()
                .write_text(text)
                .map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "exit" => {
            app.exit(0);
            Ok(json!(true))
        }
        _ => Err("Unknown native operation.".into()),
    }
}
fn start_rpc(app: &AppHandle) -> Result<Arc<Rpc>, String> {
    let (node, compiled, packaged) = runtime_paths(app)?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let executable = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .unwrap_or(std::env::current_exe().map_err(|e| e.to_string())?);
    let mut child = command(&node)
        .arg(compiled.join("desktop/controller.js"))
        .env("UMB_DESKTOP_DATA", data)
        .env(
            "UMB_DESKTOP_VERSION",
            app.package_info().version.to_string(),
        )
        .env("UMB_DESKTOP_PACKAGED", if packaged { "1" } else { "0" })
        .env("UMB_DESKTOP_EXECUTABLE", executable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("Could not start the UMB runtime: {e}"))?;
    let input = child.stdin.take().ok_or("Missing runtime input.")?;
    let output = child.stdout.take().ok_or("Missing runtime output.")?;
    let rpc = Arc::new(Rpc {
        input: Mutex::new(input),
        child: Mutex::new(child),
        pending: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
        origin: Mutex::new(None),
        closing: AtomicBool::new(false),
    });
    let reader = Arc::clone(&rpc);
    let handle = app.clone();
    thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = message["nativeId"].as_u64() {
                let method = message["method"].as_str().unwrap_or("").to_owned();
                let data = message["data"].clone();
                let rpc = Arc::clone(&reader);
                let app = handle.clone();
                thread::spawn(move || {
                    let result = native(&app, &rpc, &method, &data);
                    let reply = match result {
                        Ok(value) => json!({"nativeId":id,"result":value}),
                        Err(error) => json!({"nativeId":id,"error":error}),
                    };
                    let _ = rpc.send(&reply);
                });
            } else if let Some(id) = message["id"].as_u64() {
                if let Some(tx) = reader.pending.lock().ok().and_then(|mut p| p.remove(&id)) {
                    let reply = if let Some(error) = message["error"].as_str() {
                        Err(error.to_owned())
                    } else {
                        Ok(message["result"].clone())
                    };
                    let _ = tx.send(reply);
                }
            }
        }
        if let Ok(mut pending) = reader.pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("The desktop service stopped.".into()));
            }
        }
    });
    Ok(rpc)
}
fn runtime_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf, bool), String> {
    let resource = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("umb");
    let compiled = resource.join("payload/dist/src");
    if compiled.join("desktop/controller.js").is_file() {
        let node = if cfg!(windows) {
            resource.join("payload/runtime/node.exe")
        } else {
            resource.join("payload/runtime/bin/node")
        };
        return Ok((node, compiled, true));
    }
    if !cfg!(debug_assertions) {
        return Err("The bundled UMB runtime is missing. Reinstall UMB Desktop.".into());
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("Missing source root.")?;
    let node = std::env::var_os("UMB_DESKTOP_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("node"));
    Ok((node, root.join("dist/src"), false))
}
#[tauri::command]
async fn desktop_call(
    window: WebviewWindow,
    state: tauri::State<'_, Desktop>,
    operation: String,
    args: Value,
) -> Reply {
    let url = window.url().map_err(|e| e.to_string())?;
    let rpc = Arc::clone(&state.0);
    let allowed = match window.label() {
        "main" => {
            launcher_url_allowed(&url)
                && matches!(
                    operation.as_str(),
                    "recent"
                        | "status"
                        | "open"
                        | "open-recent"
                        | "create"
                        | "diagnose"
                        | "dependencies"
                        | "update"
                        | "install-update"
                )
        }
        "studio" => {
            studio_url_allowed(&url, &rpc.origin)
                && matches!(
                    operation.as_str(),
                    "status"
                        | "last-result"
                        | "update"
                        | "ensure-session"
                        | "home"
                        | "run"
                        | "connection"
                        | "endpoint"
                        | "watch"
                        | "install-update"
                )
        }
        _ => false,
    };
    if !allowed {
        return Err("Untrusted desktop page or operation.".into());
    }
    tauri::async_runtime::spawn_blocking(move || rpc.call(&operation, args))
        .await
        .map_err(|e| e.to_string())?
}
fn main() {
    let stdio_args: Vec<String> = std::env::args().collect();
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![desktop_call])
        .setup(move |app| {
            if stdio_args.iter().any(|s| s == "--umb-mcp-stdio") {
                let config = stdio_args
                    .iter()
                    .position(|s| s == "--config")
                    .and_then(|i| stdio_args.get(i + 1));
                let Some(config) = config else {
                    eprintln!("A project config is required.");
                    std::process::exit(1)
                };
                let (node, compiled, _) =
                    runtime_paths(app.handle()).map_err(std::io::Error::other)?;
                let status = command(node)
                    .arg(compiled.join("cli/index.js"))
                    .args(["mcp", "--stdio", "--desktop-only", "--config", config])
                    .status();
                std::process::exit(status.ok().and_then(|s| s.code()).unwrap_or(1));
            }
            let rpc = start_rpc(app.handle()).map_err(std::io::Error::other)?;
            app.manage(Desktop(Arc::clone(&rpc)));
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("launcher.html".into()))
                .title("UMB Desktop")
                .inner_size(900.0, 800.0)
                .on_navigation(launcher_url_allowed)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle().clone();
                let Some(state) = app.try_state::<Desktop>() else {
                    return;
                };
                let rpc = Arc::clone(&state.0);
                if rpc.closing.swap(true, Ordering::SeqCst) {
                    return;
                }
                tauri::async_runtime::spawn_blocking(move || {
                    match rpc.call("shutdown", json!([])) {
                        Ok(Value::Bool(true)) => app.exit(0),
                        _ => {
                            rpc.closing.store(false, Ordering::SeqCst);
                        }
                    }
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("Failed to run UMB Desktop");
}
