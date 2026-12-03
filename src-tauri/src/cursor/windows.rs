//! Win32 side of the cursor restore, all on one thread: a low-level mouse
//! hook gives the real mouse's position, a hidden message-only window
//! receives raw input from the touchscreen, and a thread timer moves the
//! cursor once the touchscreen goes quiet. A touch on the webview reaches no
//! mouse hook, so only raw input hears it. A second, repeating timer re-reads
//! the monitors and reinstalls a hook Windows dropped. This acts on the real
//! desktop, so it is verified by live QA; every decision is `plan::Tracker`.

use std::cell::RefCell;
use std::sync::mpsc;

use ::windows::Win32::Foundation::{
    ERROR_CLASS_ALREADY_EXISTS, GetLastError, HMODULE, HWND, LPARAM, LRESULT, POINT, RECT, TRUE,
    WPARAM,
};
use ::windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
use ::windows::Win32::System::LibraryLoader::GetModuleHandleW;
use ::windows::Win32::System::Threading::GetCurrentThreadId;
use ::windows::Win32::UI::Input::{
    RAWINPUTDEVICE, RAWINPUTDEVICE_FLAGS, RIDEV_INPUTSINK, RIDEV_REMOVE, RegisterRawInputDevices,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos,
    GetMessageW, HC_ACTION, HHOOK, HWND_MESSAGE, KillTimer, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE,
    PeekMessageW, PostThreadMessageW, RegisterClassW, SetCursorPos, SetTimer, SetWindowsHookExW,
    UnhookWindowsHookEx, UnregisterClassW, WH_MOUSE_LL, WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT,
    WM_QUIT, WM_TIMER, WNDCLASSW,
};
use ::windows::core::{BOOL, PCWSTR, w};

use super::plan::{CHECK_MS, Input, Point, RESTORE_DELAY_MS, Rect, Tracker, edge_among, source_of};

/// HID usage page and usage of a touch screen (Digitizers, Touch Screen).
const DIGITIZER_PAGE: u16 = 0x0D;
const TOUCH_SCREEN: u16 = 0x04;

/// The raw-input window's class.
const CLASS: PCWSTR = w!("edge-deck-touch-listener");

/// The hook thread's state. The hook, the window and the timers all run on
/// that thread, inside its `GetMessageW`, so a thread-local needs no lock.
struct HookState {
    tracker: Tracker,
    /// The running restore timer's id, 0 when none.
    timer: usize,
    /// The repeating `CHECK_MS` timer's id, 0 when none.
    check: usize,
    /// The installed mouse hook, replaced when Windows drops it.
    hook: Option<HHOOK>,
}

impl HookState {
    fn kill_timer(&mut self) {
        if self.timer != 0 {
            // SAFETY: kills a thread timer this thread created; a stale id
            // only fails.
            let _ = unsafe { KillTimer(None, self.timer) };
            self.timer = 0;
        }
    }

    /// (Re)start the restore timer. A thread timer gets a fresh id each
    /// time, so the old one is killed first.
    fn arm(&mut self) {
        self.kill_timer();
        // SAFETY: a thread timer with no callback; it posts WM_TIMER to this
        // thread's queue.
        self.timer = unsafe { SetTimer(None, 0, RESTORE_DELAY_MS, None) };
    }
}

thread_local! {
    static STATE: RefCell<Option<HookState>> = const { RefCell::new(None) };
}

/// Run `f` on the thread's state, if it is there and free. `try_borrow`: a
/// panic must never unwind out of a Win32 callback.
fn with_state<R>(f: impl FnOnce(&mut HookState) -> R) -> Option<R> {
    STATE.with(|cell| {
        let mut state = cell.try_borrow_mut().ok()?;
        state.as_mut().map(f)
    })
}

/// Update the tracker and maybe (re)arm the timer.
fn feed(input: Input) {
    with_state(|state| {
        if state.tracker.on_input(input) {
            state.arm();
        }
    });
}

/// The hook: classify, feed, pass on. It never blocks, never moves the
/// cursor and never swallows an event.
unsafe extern "system" fn on_mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        // SAFETY: for HC_ACTION, lparam points to an MSLLHOOKSTRUCT that is
        // valid for the duration of this call.
        let info = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        feed(Input::Hook {
            source: source_of(info.dwExtraInfo),
            point: Point {
                x: info.pt.x,
                y: info.pt.y,
            },
        });
    }
    // SAFETY: passes the event on unchanged; the hook handle is ignored.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// The message-only window: every WM_INPUT is touch activity. The report
/// itself is not read; DefWindowProcW frees it.
unsafe extern "system" fn on_window(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_INPUT {
        feed(Input::TouchReport);
    }
    // SAFETY: default handling of this window's own message.
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

/// The cursor position; `None` when it can't be read (another desktop is
/// active, as while the workstation is locked).
fn cursor_pos() -> Option<Point> {
    let mut cursor = POINT::default();
    // SAFETY: writes the cursor position into a local POINT.
    unsafe { GetCursorPos(&mut cursor) }.ok()?;
    Some(Point {
        x: cursor.x,
        y: cursor.y,
    })
}

/// Which of this thread's timers a WM_TIMER is for.
enum Tick {
    Restore,
    Check,
}

/// A WM_TIMER for `id` arrived. The restore timer is one-shot: it is matched
/// and killed before anything else, so no later failure can leave it
/// ticking. A stale id (killed after it was queued) does nothing.
fn on_timer(id: usize, module: HMODULE) {
    let tick = with_state(|state| {
        if id == state.check {
            Some(Tick::Check)
        } else if id == state.timer {
            state.kill_timer();
            Some(Tick::Restore)
        } else {
            None
        }
    })
    .flatten();
    match tick {
        Some(Tick::Restore) => restore(),
        Some(Tick::Check) => check(module),
        None => {}
    }
}

/// Move the cursor back when the tracker says so. A failed cursor read
/// leaves the restore due but unarmed; the next report or mouse event
/// replaces it.
fn restore() {
    let Some(cursor) = cursor_pos() else {
        return;
    };
    // Moved with the state released: should the move reach the hook on this
    // thread, it reads as a mouse event at the target, which changes nothing.
    if let Some(p) = with_state(|state| state.tracker.due(cursor)).flatten() {
        // SAFETY: plain cursor move; no memory is passed.
        let _ = unsafe { SetCursorPos(p.x, p.y) };
    }
}

/// Every `CHECK_MS`: follow the Edge through display changes, and put the
/// hook back if Windows dropped it. The monitors are polled because a
/// message-only window gets no broadcast, so no WM_DISPLAYCHANGE. No cursor
/// to read: no hook verdict this time.
fn check(module: HMODULE) {
    let monitors = monitors();
    if !monitors.is_empty() {
        with_state(|state| state.tracker.set_edge(edge_among(&monitors)));
    }
    if let Some(cursor) = cursor_pos()
        && with_state(|state| state.tracker.hook_lost(cursor)) == Some(true)
    {
        rehook(module);
    }
}

/// Install a fresh hook in place of the old one. The new one goes in first,
/// so a failure keeps the old, which may still be alive. Unhooking one that
/// Windows already removed fails harmlessly.
fn rehook(module: HMODULE) {
    let Ok(fresh) = hook_mouse(module) else {
        return;
    };
    let stale = with_state(|state| state.hook.replace(fresh)).unwrap_or(Some(fresh));
    if let Some(stale) = stale {
        // SAFETY: removes a hook this thread installed.
        let _ = unsafe { UnhookWindowsHookEx(stale) };
    }
}

/// `EnumDisplayMonitors` callback: add each monitor's rectangle to the
/// `Vec<Rect>` behind `data`. Never panics: a push only allocates.
unsafe extern "system" fn add_monitor(
    _monitor: HMONITOR,
    _dc: HDC,
    rect: *mut RECT,
    data: LPARAM,
) -> BOOL {
    // SAFETY: `data` is the `Vec` that `monitors` lends for this enumeration
    // and `rect` the monitor's rectangle, both valid for the call.
    let (list, r) = unsafe { (&mut *(data.0 as *mut Vec<Rect>), &*rect) };
    if let Some(r) = Rect::from_edges(r.left, r.top, r.right, r.bottom) {
        list.push(r);
    }
    TRUE
}

/// Every monitor's rectangle in physical pixels; empty when they can't be
/// read.
fn monitors() -> Vec<Rect> {
    let mut list: Vec<Rect> = Vec::new();
    // SAFETY: `add_monitor` only writes to `list`, which outlives the call.
    let read = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(add_monitor),
            LPARAM(&raw mut list as isize),
        )
    };
    if read.as_bool() { list } else { Vec::new() }
}

/// The touchscreen raw-input registration, sent to `target` even while
/// another window has focus; with `RIDEV_REMOVE` and no target, its removal.
fn touch_device(flags: RAWINPUTDEVICE_FLAGS, target: HWND) -> [RAWINPUTDEVICE; 1] {
    [RAWINPUTDEVICE {
        usUsagePage: DIGITIZER_PAGE,
        usUsage: TOUCH_SCREEN,
        dwFlags: flags,
        hwndTarget: target,
    }]
}

/// A low-level mouse hook on the calling thread, which must pump messages
/// for it to be called.
fn hook_mouse(module: HMODULE) -> ::windows::core::Result<HHOOK> {
    // SAFETY: `on_mouse` matches HOOKPROC and lives as long as the process;
    // a low-level hook is called on the installing thread only.
    unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), Some(module.into()), 0) }
}

/// Register the window class. One an earlier listener in this process left
/// behind (same name, same `on_window`) is used as it is.
fn register_class(module: HMODULE) -> Result<(), String> {
    let wc = WNDCLASSW {
        lpfnWndProc: Some(on_window),
        hInstance: module.into(),
        lpszClassName: CLASS,
        ..Default::default()
    };
    // SAFETY: `wc` and its static class name outlive the call; `on_window`
    // matches WNDPROC and lives as long as the process.
    let registered = unsafe { RegisterClassW(&wc) } != 0;
    // SAFETY: reads this thread's last error, set by the failed call.
    if registered || unsafe { GetLastError() } == ERROR_CLASS_ALREADY_EXISTS {
        Ok(())
    } else {
        Err(format!(
            "touch window class unavailable: {}",
            ::windows::core::Error::from_thread()
        ))
    }
}

/// Install the hook and create the raw-input window on the calling thread,
/// which must pump messages for either to be called.
fn install(module: HMODULE) -> Result<(HHOOK, HWND), String> {
    register_class(module)?;
    // SAFETY: a message-only window (no size, never shown) of the class
    // just registered, owned by this thread.
    let hwnd = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            CLASS,
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            Some(module.into()),
            None,
        )
    }
    .map_err(|e| {
        uninstall(module, None, None);
        format!("touch window unavailable: {e}")
    })?;
    let device = touch_device(RIDEV_INPUTSINK, hwnd);
    // SAFETY: one valid RAWINPUTDEVICE whose target is this thread's window.
    let registered =
        unsafe { RegisterRawInputDevices(&device, std::mem::size_of::<RAWINPUTDEVICE>() as u32) };
    match registered.and_then(|()| hook_mouse(module)) {
        Ok(hook) => Ok((hook, hwnd)),
        Err(e) => {
            uninstall(module, None, Some(hwnd));
            Err(format!("touch listener unavailable: {e}"))
        }
    }
}

/// Undo `install`: unhook, drop the raw-input registration, destroy the
/// window and unregister its class, so a later start registers it afresh.
/// Each step only fails if it was never done.
fn uninstall(module: HMODULE, hook: Option<HHOOK>, hwnd: Option<HWND>) {
    if let Some(hook) = hook {
        // SAFETY: removes the hook this thread installed.
        let _ = unsafe { UnhookWindowsHookEx(hook) };
    }
    if let Some(hwnd) = hwnd {
        let device = touch_device(RIDEV_REMOVE, HWND::default());
        // SAFETY: one valid RAWINPUTDEVICE asking to remove this process's
        // touchscreen registration.
        let _ = unsafe {
            RegisterRawInputDevices(&device, std::mem::size_of::<RAWINPUTDEVICE>() as u32)
        };
        // SAFETY: destroys the window this thread created.
        let _ = unsafe { DestroyWindow(hwnd) };
    }
    // SAFETY: unregisters this module's class once no window of it is
    // left; fails harmlessly if it is not registered.
    let _ = unsafe { UnregisterClassW(CLASS, Some(module.into())) };
}

/// Install, report this thread's id (or the error), then pump messages
/// until WM_QUIT.
fn run(edge: Rect, ready: &mpsc::Sender<Result<u32, String>>) {
    let mut msg = MSG::default();
    // SAFETY: creates this thread's message queue so a WM_QUIT posted as
    // soon as `start` returns is not lost; removes nothing.
    let _ = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };
    // SAFETY: the handle of this executable, which holds the callbacks.
    let module = match unsafe { GetModuleHandleW(None) } {
        Ok(module) => module,
        Err(e) => {
            let _ = ready.send(Err(format!("no module handle: {e}")));
            return;
        }
    };
    // Nothing is called back before the loop below, so the state can follow.
    let (hook, hwnd) = match install(module) {
        Ok(installed) => installed,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    STATE.with_borrow_mut(|state| {
        *state = Some(HookState {
            tracker: Tracker::new(edge),
            timer: 0,
            // SAFETY: a repeating thread timer with no callback; it posts
            // WM_TIMER to this thread's queue.
            check: unsafe { SetTimer(None, 0, CHECK_MS, None) },
            hook: Some(hook),
        });
    });
    // SAFETY: reads the calling thread's id.
    let _ = ready.send(Ok(unsafe { GetCurrentThreadId() }));
    // SAFETY: a standard message loop on this thread's own queue; 0 is
    // WM_QUIT and -1 an error, both end it.
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
        if msg.message == WM_TIMER && msg.hwnd.is_invalid() {
            on_timer(msg.wParam.0, module);
        } else {
            // SAFETY: hands a message this thread received to its window.
            unsafe { DispatchMessageW(&msg) };
        }
    }
    let hook = STATE.with_borrow_mut(|state| {
        let mut ended = state.take()?;
        ended.kill_timer();
        // SAFETY: kills the check timer this thread created.
        let _ = unsafe { KillTimer(None, ended.check) };
        ended.hook
    });
    uninstall(module, hook, Some(hwnd));
}

/// The running listener thread.
pub struct Restorer {
    thread_id: u32,
}

impl Restorer {
    /// Start the listener thread for an Edge at `edge`.
    pub fn start(edge: Rect) -> Result<Self, String> {
        let (ready, started) = mpsc::channel();
        std::thread::Builder::new()
            .name("cursor-restore".to_string())
            .spawn(move || run(edge, &ready))
            .map_err(|e| e.to_string())?;
        let thread_id = started
            .recv()
            .map_err(|_| "cursor restore thread ended".to_string())??;
        Ok(Restorer { thread_id })
    }

    /// Ask the listener thread to clean up and end.
    pub fn stop(&self) {
        // SAFETY: posts WM_QUIT to the thread's queue; fails harmlessly if
        // the thread is gone.
        let _ = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
    }
}
