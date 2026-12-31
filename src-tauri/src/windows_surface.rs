use crate::diag;
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{NavigationCompletedEventHandler, ProcessFailedEventHandler};
use windows::{
    core::BOOL,
    Win32::{
        Foundation::{HWND, RECT},
        UI::WindowsAndMessaging::{
            GetClientRect, IsWindowVisible, SetWindowPos, SWP_HIDEWINDOW, SWP_NOACTIVATE,
            SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        },
    },
};

pub fn verify_hidden(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    if !window.is_visible().unwrap_or(false) && !unsafe { IsWindowVisible(hwnd).as_bool() } {
        return Ok(());
    }
    // Tao can skip an already-hidden transition based on cached flags.
    diag::window(window, "hide_native_window fallback");
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
        )
        .map_err(|e| {
            diag::log(
                window.app_handle(),
                format!("SetWindowPos hide failed hr={:#x}", e.code().0),
            );
            e.to_string()
        })?;
        if IsWindowVisible(hwnd).as_bool() {
            return Err("Windows 未能隐藏窗口".into());
        }
    }
    Ok(())
}

fn checked<T>(app: &AppHandle, operation: &str, result: windows::core::Result<T>) -> Option<T> {
    result
        .map_err(|e| {
            diag::log(
                app,
                format!("WebView2 {operation} failed hr={:#x}", e.code().0),
            )
        })
        .ok()
}

pub fn sync_windows_webview_surface(window: &WebviewWindow) {
    // Wry owns a child HWND as well as the controller. Restore the container first.
    let app = window.app_handle();
    let webview: &tauri::Webview = window.as_ref();
    if webview.show().is_err() {
        diag::log(app, "WebView2 container show failed");
    }
    if let Ok(size) = window.inner_size() {
        if size.width > 0 && size.height > 0 && webview.set_size(size).is_err() {
            diag::log(app, "WebView2 container resize failed");
        }
    }

    let handle = app.clone();
    // with_webview keeps all COM calls on the UI thread.
    let dispatch = window.with_webview(move |view| unsafe {
        let app = &handle;
        let controller = view.controller();
        let mut visible = BOOL::default();
        checked(app, "IsVisible", controller.IsVisible(&mut visible));
        if !visible.as_bool() {
            checked(app, "SetIsVisible", controller.SetIsVisible(true));
        }

        let mut parent = HWND::default();
        let mut client = RECT::default();
        if checked(app, "ParentWindow", controller.ParentWindow(&mut parent)).is_none()
            || checked(app, "GetClientRect", GetClientRect(parent, &mut client)).is_none()
        {
            return;
        }
        let mut bounds = RECT::default();
        checked(app, "Bounds", controller.Bounds(&mut bounds));
        let target = RECT {
            left: 0,
            top: 0,
            right: client.right - client.left,
            bottom: client.bottom - client.top,
        };
        diag::log(
            app,
            format!(
                "WebView2 sync visible={} bounds={bounds:?} client={target:?}",
                visible.as_bool()
            ),
        );
        if target.right > 0 && target.bottom > 0 && bounds != target {
            checked(app, "SetBounds", controller.SetBounds(target));
        }
        checked(
            app,
            "NotifyParentWindowPositionChanged",
            controller.NotifyParentWindowPositionChanged(),
        );
    });
    if dispatch.is_err() {
        diag::log(app, "WebView2 sync dispatch failed");
    }
}

pub fn attach_diagnostics(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let dispatch = window.with_webview(move |view| unsafe {
        let Some(core) = checked(&app, "CoreWebView2", view.controller().CoreWebView2()) else {
            return;
        };
        // WebView2 retains both handlers for the lifetime of this webview. Never
        // reload from a failure callback: the editor may have unsaved changes.
        let process_app = app.clone();
        let process = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut kind = Default::default();
            let kind = args
                .and_then(|args| {
                    checked(
                        &process_app,
                        "ProcessFailedKind",
                        args.ProcessFailedKind(&mut kind),
                    )
                })
                .map(|_| kind.0);
            diag::log(
                &process_app,
                format!("WebView2 ProcessFailed kind={kind:?}"),
            );
            Ok(())
        }));
        let mut token = 0;
        checked(
            &app,
            "add_ProcessFailed",
            core.add_ProcessFailed(&process, &mut token),
        );

        let nav_app = app.clone();
        let navigation = NavigationCompletedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                diag::log(&nav_app, "WebView2 NavigationCompleted without args");
                return Ok(());
            };
            let mut success = BOOL::default();
            checked(&nav_app, "IsSuccess", args.IsSuccess(&mut success));
            if !success.as_bool() {
                let mut status = Default::default();
                let status = checked(&nav_app, "WebErrorStatus", args.WebErrorStatus(&mut status))
                    .map(|_| status.0);
                diag::log(
                    &nav_app,
                    format!("WebView2 NavigationCompleted success=false WebErrorStatus={status:?}"),
                );
            }
            Ok(())
        }));
        checked(
            &app,
            "add_NavigationCompleted",
            core.add_NavigationCompleted(&navigation, &mut token),
        );
    });
    if dispatch.is_err() {
        diag::log(window.app_handle(), "WebView2 diagnostics dispatch failed");
    }
}
