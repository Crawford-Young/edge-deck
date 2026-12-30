//! obs-websocket v5 message shapes: the ones the watcher sends and reads.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Command, Output, Pending};

/// `EventSubscription` bits: General, Config (carries
/// `CurrentSceneCollectionChanged`), Scenes, Inputs and Outputs.
pub const EVENT_SUBSCRIPTIONS: u64 = 1 | 1 << 1 | 1 << 2 | 1 << 3 | 1 << 6;
/// `WebSocketCloseCode::AuthenticationFailed`.
pub const AUTH_FAILED_CLOSE: u16 = 4009;
/// The only RPC version obs-websocket v5 speaks.
pub const RPC_VERSION: u64 = 1;

/// `ObsOutputState`: the output is on its way up or down. Both come with
/// `outputActive: false`, though a stopping output is still up.
const OUTPUT_STARTING: &str = "OBS_WEBSOCKET_OUTPUT_STARTING";
const OUTPUT_STOPPING: &str = "OBS_WEBSOCKET_OUTPUT_STOPPING";
/// `ObsOutputState`: a paused recording, `outputActive: false` but still open.
const OUTPUT_PAUSED: &str = "OBS_WEBSOCKET_OUTPUT_PAUSED";
/// `ObsOutputState`: the output lost its server and is reconnecting. It comes
/// with `outputActive: false`, though the output is still up and
/// `GetStreamStatus` answers `outputActive: true` for it.
const OUTPUT_RECONNECTING: &str = "OBS_WEBSOCKET_OUTPUT_RECONNECTING";

/// `RequestStatus::NotReady`: OBS is starting up, shutting down or swapping its
/// scene collection.
const NOT_READY: u64 = 207;

/// Prefix of every request id the watcher sends.
const ID_PREFIX: &str = "edge-deck:";
/// Request id prefix of `GetInputMute`; the input name follows, since the
/// response does not repeat it.
const MUTE_ID_PREFIX: &str = "edge-deck:mute:";
/// Request id prefix of `GetStreamStatus`; the request's number follows, so an
/// answer can be placed before or after an event.
const STATUS_ID_PREFIX: &str = "edge-deck:stream-status:";

/// The `authentication` object of a Hello.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Challenge {
    pub challenge: String,
    pub salt: String,
}

/// The `GetStreamStatus` fields health is built from.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct StreamStatus {
    /// Which `stream_status_request` this answers.
    pub number: u64,
    /// True while reconnecting too.
    pub active: bool,
    pub reconnecting: bool,
    pub bytes: f64,
    pub duration_ms: f64,
    pub skipped_frames: f64,
    pub total_frames: f64,
}

/// The `GetStats` fields health is built from.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Stats {
    pub cpu_pct: f64,
    pub render_ms: f64,
    pub render_skipped_frames: f64,
    pub render_total_frames: f64,
}

/// A server message, reduced to what the watcher acts on.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// OpCode 0; `Some` when the server requires authentication.
    Hello(Option<Challenge>),
    /// OpCode 2.
    Identified,
    /// A `GetSceneList` response: scene names top first, and the program scene.
    SceneList {
        scenes: Vec<String>,
        program: Option<String>,
    },
    /// `CurrentProgramSceneChanged`.
    ProgramScene(String),
    /// A `GetSpecialInputs` response: the `mic1` and `desktop1` input names.
    SpecialInputs {
        mic: Option<String>,
        desktop: Option<String>,
    },
    /// A `GetInputMute` response or an `InputMuteStateChanged` event.
    Muted { input: String, muted: bool },
    /// `StreamStateChanged`, but for the reconnecting state.
    Streaming(bool),
    /// `StreamStateChanged` with `OBS_WEBSOCKET_OUTPUT_RECONNECTING`.
    Reconnecting,
    /// `RecordStateChanged`.
    Recording(bool),
    /// A `GetRecordStatus` response.
    RecordStatus(bool),
    /// A `GetStreamStatus` response.
    StreamStatus(StreamStatus),
    /// A `GetStats` response.
    Stats(Stats),
    /// `CurrentSceneCollectionChanged`: scenes and special inputs are new.
    CollectionChanged,
    /// `SceneListChanged` or `SceneNameChanged`.
    ScenesChanged,
    /// `InputCreated`, `InputRemoved` or `InputNameChanged`: the special inputs may differ.
    InputsChanged,
    /// OBS is shutting down, which ends its outputs.
    Exiting,
    /// An output is on its way up or down (`StreamStateChanged`, `RecordStateChanged`).
    Pending(Output, Pending),
    /// OBS took a webview command. For an output that is not yet a start or a stop.
    Accepted,
    /// OBS refused a webview command; `output` is the one it was for, if any.
    Refused {
        output: Option<Output>,
        message: String,
    },
    /// One of the watcher's own reads failed and has to be asked again: any read
    /// OBS was not ready for, or one that no health sample repeats.
    ReadFailed,
    /// Anything else, including other failed reads and malformed text.
    Ignored,
}

/// `base64(sha256(base64(sha256(password + salt)) + challenge))`.
pub fn auth_string(password: &str, salt: &str, challenge: &str) -> String {
    let hash = |text: String| STANDARD.encode(Sha256::digest(text.as_bytes()));
    hash(hash(format!("{password}{salt}")) + challenge)
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

/// Scene names top first. obs-websocket numbers `sceneIndex` from the bottom
/// of OBS's list, so the highest index is the top scene.
fn scene_names(scenes: &Value) -> Vec<String> {
    let mut named: Vec<(u64, String)> = scenes
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|scene| Some((scene["sceneIndex"].as_u64()?, text(&scene["sceneName"])?)))
        .collect();
    named.sort_by_key(|(index, _)| std::cmp::Reverse(*index));
    named.into_iter().map(|(_, name)| name).collect()
}

/// `StreamStateChanged` or `RecordStateChanged`, read from `outputState` where
/// `outputActive` alone misleads.
fn output_changed(output: Output, data: &Value) -> Incoming {
    let active = data["outputActive"].as_bool();
    match (output, data["outputState"].as_str()) {
        (_, Some(OUTPUT_STARTING)) => Incoming::Pending(output, Pending::Starting),
        (_, Some(OUTPUT_STOPPING)) => Incoming::Pending(output, Pending::Stopping),
        (Output::Stream, Some(OUTPUT_RECONNECTING)) => Incoming::Reconnecting,
        (Output::Record, Some(OUTPUT_PAUSED)) => Incoming::Recording(true),
        (Output::Stream, _) => active.map_or(Incoming::Ignored, Incoming::Streaming),
        (Output::Record, _) => active.map_or(Incoming::Ignored, Incoming::Recording),
    }
}

fn parse_event(kind: &str, data: &Value) -> Incoming {
    match kind {
        "CurrentProgramSceneChanged" => {
            text(&data["sceneName"]).map_or(Incoming::Ignored, Incoming::ProgramScene)
        }
        "InputMuteStateChanged" => match (text(&data["inputName"]), data["inputMuted"].as_bool()) {
            (Some(input), Some(muted)) => Incoming::Muted { input, muted },
            _ => Incoming::Ignored,
        },
        "StreamStateChanged" => output_changed(Output::Stream, data),
        "RecordStateChanged" => output_changed(Output::Record, data),
        "CurrentSceneCollectionChanged" => Incoming::CollectionChanged,
        "SceneListChanged" | "SceneNameChanged" => Incoming::ScenesChanged,
        "InputCreated" | "InputRemoved" | "InputNameChanged" => Incoming::InputsChanged,
        "ExitStarted" => Incoming::Exiting,
        _ => Incoming::Ignored,
    }
}

/// What a webview command's request is for, and how its refusal reads; `None`
/// for the watcher's own reads.
fn command_target(kind: &str) -> Option<(Option<Output>, &'static str)> {
    let output = |output: Output, pending| Some((Some(output), output.failed(pending)));
    match kind {
        "SetCurrentProgramScene" => Some((None, "Couldn't switch the scene")),
        "SetInputMute" => Some((None, "Couldn't change the mute")),
        "StartStream" => output(Output::Stream, Pending::Starting),
        "StopStream" => output(Output::Stream, Pending::Stopping),
        "StartRecord" => output(Output::Record, Pending::Starting),
        "StopRecord" => output(Output::Record, Pending::Stopping),
        _ => None,
    }
}

/// OBS's own words for a refusal, else its `RequestStatus` code in ours.
fn refusal_reason(status: &Value) -> String {
    match (status["comment"].as_str(), status["code"].as_u64()) {
        (Some(comment), _) if !comment.is_empty() => comment.to_owned(),
        (_, Some(NOT_READY)) => "OBS isn't ready, try again".into(),
        (_, Some(500)) => "it's already running".into(),
        (_, Some(501)) => "it isn't running".into(),
        (_, code) => format!("OBS error {}", code.unwrap_or(0)),
    }
}

/// A response to a webview command; `None` when it answers one of our reads.
fn command_reply(kind: &str, status: &Value) -> Option<Incoming> {
    let (output, failed) = command_target(kind)?;
    Some(if status["result"] == true {
        Incoming::Accepted
    } else {
        Incoming::Refused {
            output,
            message: format!("{failed}: {}", refusal_reason(status)),
        }
    })
}

/// A read the health sample does not repeat, so a failed one is lost unless redone.
fn read_only_once(kind: &str) -> bool {
    matches!(kind, "GetSceneList" | "GetSpecialInputs" | "GetInputMute")
}

fn parse_response(kind: &str, id: &str, data: &Value) -> Incoming {
    match kind {
        "GetSceneList" => Incoming::SceneList {
            scenes: scene_names(&data["scenes"]),
            program: text(&data["currentProgramSceneName"]),
        },
        "GetSpecialInputs" => Incoming::SpecialInputs {
            mic: text(&data["mic1"]),
            desktop: text(&data["desktop1"]),
        },
        "GetInputMute" => match (
            id.strip_prefix(MUTE_ID_PREFIX),
            data["inputMuted"].as_bool(),
        ) {
            (Some(input), Some(muted)) => Incoming::Muted {
                input: input.to_owned(),
                muted,
            },
            _ => Incoming::Ignored,
        },
        "GetStreamStatus" => data["outputActive"]
            .as_bool()
            .map_or(Incoming::Ignored, |active| {
                Incoming::StreamStatus(StreamStatus {
                    number: id
                        .strip_prefix(STATUS_ID_PREFIX)
                        .and_then(|number| number.parse().ok())
                        .unwrap_or(0),
                    active,
                    reconnecting: data["outputReconnecting"] == true,
                    bytes: number(&data["outputBytes"]),
                    duration_ms: number(&data["outputDuration"]),
                    skipped_frames: number(&data["outputSkippedFrames"]),
                    total_frames: number(&data["outputTotalFrames"]),
                })
            }),
        "GetRecordStatus" => data["outputActive"]
            .as_bool()
            .map_or(Incoming::Ignored, Incoming::RecordStatus),
        "GetStats" => Incoming::Stats(Stats {
            cpu_pct: number(&data["cpuUsage"]),
            render_ms: number(&data["averageFrameRenderTime"]),
            render_skipped_frames: number(&data["renderSkippedFrames"]),
            render_total_frames: number(&data["renderTotalFrames"]),
        }),
        _ => Incoming::Ignored,
    }
}

pub fn parse_incoming(text: &str) -> Incoming {
    let Ok(msg) = serde_json::from_str::<Value>(text) else {
        return Incoming::Ignored;
    };
    let d = &msg["d"];
    match msg["op"].as_u64() {
        Some(0) => {
            let auth = &d["authentication"];
            let challenge = auth["challenge"].as_str().zip(auth["salt"].as_str());
            Incoming::Hello(challenge.map(|(challenge, salt)| Challenge {
                challenge: challenge.to_owned(),
                salt: salt.to_owned(),
            }))
        }
        Some(2) => Incoming::Identified,
        Some(5) => parse_event(d["eventType"].as_str().unwrap_or(""), &d["eventData"]),
        Some(7) => {
            let kind = d["requestType"].as_str().unwrap_or("");
            let status = &d["requestStatus"];
            match command_reply(kind, status) {
                Some(reply) => reply,
                None if status["result"] == true => parse_response(
                    kind,
                    d["requestId"].as_str().unwrap_or(""),
                    &d["responseData"],
                ),
                None if status["code"] == NOT_READY || read_only_once(kind) => Incoming::ReadFailed,
                None => Incoming::Ignored,
            }
        }
        _ => Incoming::Ignored,
    }
}

/// The Identify (OpCode 1) message. `authentication` is included only when the
/// server asked for it and a password is known.
pub fn identify(password: Option<&str>, challenge: Option<&Challenge>) -> String {
    let mut d = json!({"rpcVersion": RPC_VERSION, "eventSubscriptions": EVENT_SUBSCRIPTIONS});
    if let (Some(password), Some(c)) = (password, challenge) {
        d["authentication"] = auth_string(password, &c.salt, &c.challenge).into();
    }
    json!({"op": 1, "d": d}).to_string()
}

fn request_with_id(kind: &str, id: String, data: Option<Value>) -> String {
    let mut d = json!({"requestType": kind, "requestId": id});
    if let Some(data) = data {
        d["requestData"] = data;
    }
    json!({"op": 6, "d": d}).to_string()
}

/// A Request (OpCode 6) with no request data.
pub fn request(kind: &str) -> String {
    request_with_id(kind, format!("{ID_PREFIX}{kind}"), None)
}

/// A `GetInputMute` request whose id names the input.
pub fn input_mute_request(input: &str) -> String {
    request_with_id(
        "GetInputMute",
        format!("{MUTE_ID_PREFIX}{input}"),
        Some(json!({"inputName": input})),
    )
}

/// A `GetStreamStatus` request whose id carries its `number`.
pub fn stream_status_request(number: u64) -> String {
    request_with_id(
        "GetStreamStatus",
        format!("{STATUS_ID_PREFIX}{number}"),
        None,
    )
}

/// The request that carries out a webview command.
pub fn command_request(command: &Command) -> String {
    let (kind, data) = match command {
        Command::SetScene(scene) => ("SetCurrentProgramScene", Some(json!({"sceneName": scene}))),
        Command::SetMute { input, muted } => (
            "SetInputMute",
            Some(json!({"inputName": input, "inputMuted": muted})),
        ),
        Command::Stream(true) => ("StartStream", None),
        Command::Stream(false) => ("StopStream", None),
        Command::Record(true) => ("StartRecord", None),
        Command::Record(false) => ("StopRecord", None),
    };
    request_with_id(kind, format!("{ID_PREFIX}{kind}"), data)
}

/// The once-a-second health sample; `number` is its `stream_status_request`'s.
/// The record status is in it because OBS can send two record events swapped,
/// which would leave the state wrong for good.
pub fn health_requests(number: u64) -> Vec<String> {
    vec![
        request("GetStats"),
        stream_status_request(number),
        request("GetRecordStatus"),
    ]
}

/// The read after Identified: everything the state is built from but health and
/// the mute states, which follow the special inputs.
pub fn full_read(number: u64) -> Vec<String> {
    vec![
        request("GetSceneList"),
        request("GetSpecialInputs"),
        stream_status_request(number),
        request("GetRecordStatus"),
    ]
}

/// The health sample that also redoes the full read. `GetStreamStatus` is in
/// both and goes out once: a second sample in the same tick would measure the
/// bitrate over no time.
pub fn reread_requests(number: u64) -> Vec<String> {
    let mut requests = full_read(number);
    requests.push(request("GetStats"));
    requests
}

/// Requests a message calls for: mute states for the special inputs, and
/// re-reads after OBS reports a structural change.
pub fn follow_ups(incoming: &Incoming) -> Vec<String> {
    match incoming {
        Incoming::SpecialInputs { mic, desktop } => [mic, desktop]
            .into_iter()
            .flatten()
            .map(|input| input_mute_request(input))
            .collect(),
        Incoming::CollectionChanged => vec![request("GetSceneList"), request("GetSpecialInputs")],
        Incoming::ScenesChanged => vec![request("GetSceneList")],
        Incoming::InputsChanged => vec![request("GetSpecialInputs")],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn obs_shutting_down_is_its_own_message() {
        let msg = r#"{"op":5,"d":{"eventType":"ExitStarted","eventIntent":1}}"#;
        assert_eq!(parse_incoming(msg), Incoming::Exiting);
    }

    fn challenge() -> Challenge {
        Challenge {
            challenge: "c3ludGhldGljLWNoYWxsZW5nZQ==".into(),
            salt: "c3ludGhldGljLXNhbHQ=".into(),
        }
    }

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    fn event(kind: &str, data: Value) -> Incoming {
        parse_incoming(
            &json!({"op":5,"d":{"eventType":kind,"eventIntent":1,"eventData":data}}).to_string(),
        )
    }

    fn response(kind: &str, id: &str, data: Value) -> Incoming {
        parse_incoming(
            &json!({"op":7,"d":{"requestType":kind,"requestId":id,
                "requestStatus":{"result":true,"code":100},"responseData":data}})
            .to_string(),
        )
    }

    fn types(requests: &[String]) -> Vec<String> {
        requests
            .iter()
            .map(|r| parse(r)["d"]["requestType"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn auth_string_matches_synthetic_vectors() {
        // Expected values computed independently with Node's crypto module.
        assert_eq!(
            auth_string(
                "synthetic-password",
                "c3ludGhldGljLXNhbHQ=",
                "c3ludGhldGljLWNoYWxsZW5nZQ=="
            ),
            "/Sx6qoKgtsNiZXK0LdvlJ/1JoH0HCWJh68/9dARmv6I="
        );
        assert_eq!(
            auth_string("another-placeholder", "AAAAsaltAAAA", "BBBBchallengeBBBB"),
            "nYjDvTr0gVfIb399515x2mOfDXCcMbVXYStrVV6Ub+M="
        );
    }

    #[test]
    fn hello_with_and_without_authentication() {
        let with = json!({"op":0,"d":{"obsWebSocketVersion":"5.0.0","rpcVersion":1,
            "authentication":{"challenge":"c3ludGhldGljLWNoYWxsZW5nZQ==","salt":"c3ludGhldGljLXNhbHQ="}}});
        assert_eq!(
            parse_incoming(&with.to_string()),
            Incoming::Hello(Some(challenge()))
        );
        let without = json!({"op":0,"d":{"obsWebSocketVersion":"5.0.0","rpcVersion":1}});
        assert_eq!(parse_incoming(&without.to_string()), Incoming::Hello(None));
        let partial = json!({"op":0,"d":{"rpcVersion":1,"authentication":{"salt":"s"}}});
        assert_eq!(parse_incoming(&partial.to_string()), Incoming::Hello(None));
    }

    #[test]
    fn identified() {
        let msg = json!({"op":2,"d":{"negotiatedRpcVersion":1}});
        assert_eq!(parse_incoming(&msg.to_string()), Incoming::Identified);
    }

    #[test]
    fn stream_and_record_state_events() {
        for active in [true, false] {
            let data = json!({"outputActive":active,"outputState":"OBS_WEBSOCKET_OUTPUT_STARTED"});
            assert_eq!(
                event("StreamStateChanged", data.clone()),
                Incoming::Streaming(active)
            );
            assert_eq!(
                event("RecordStateChanged", data),
                Incoming::Recording(active)
            );
        }
        assert_eq!(event("StreamStateChanged", json!({})), Incoming::Ignored);
        assert_eq!(
            event("RecordStateChanged", json!({"outputActive":"yes"})),
            Incoming::Ignored
        );
    }

    #[test]
    fn a_reconnecting_stream_is_not_a_stopped_one() {
        // obs-websocket sends `outputActive: false` with the reconnecting state,
        // though the output is still up and `GetStreamStatus` calls it active.
        let stream = |state: &str, active: bool| {
            event(
                "StreamStateChanged",
                json!({"outputActive":active,"outputState":state}),
            )
        };
        assert_eq!(
            stream("OBS_WEBSOCKET_OUTPUT_RECONNECTING", false),
            Incoming::Reconnecting
        );
        assert_eq!(
            stream("OBS_WEBSOCKET_OUTPUT_RECONNECTED", true),
            Incoming::Streaming(true)
        );
        assert_eq!(
            stream("OBS_WEBSOCKET_OUTPUT_STOPPED", false),
            Incoming::Streaming(false)
        );
    }

    #[test]
    fn stream_status_carries_the_reconnecting_flag() {
        for reconnecting in [true, false] {
            assert_eq!(
                response(
                    "GetStreamStatus",
                    "x",
                    json!({"outputActive":true,"outputReconnecting":reconnecting})
                ),
                Incoming::StreamStatus(StreamStatus {
                    active: true,
                    reconnecting,
                    ..StreamStatus::default()
                })
            );
        }
    }

    #[test]
    fn an_output_in_transition_or_paused_is_read_from_its_state() {
        // obs-websocket sends `outputActive: false` with every one of these.
        let output = |kind: &str, state: &str| {
            let state = format!("OBS_WEBSOCKET_OUTPUT_{state}");
            event(kind, json!({"outputActive":false,"outputState":state}))
        };
        for (kind, which) in [
            ("StreamStateChanged", Output::Stream),
            ("RecordStateChanged", Output::Record),
        ] {
            for (state, pending) in [
                ("STARTING", Pending::Starting),
                ("STOPPING", Pending::Stopping),
            ] {
                assert_eq!(output(kind, state), Incoming::Pending(which, pending));
            }
        }
        assert_eq!(
            output("RecordStateChanged", "PAUSED"),
            Incoming::Recording(true)
        );
    }

    fn reply(kind: &str, status: Value) -> Incoming {
        parse_incoming(
            &json!({"op":7,"d":{"requestType":kind,"requestId":"x","requestStatus":status}})
                .to_string(),
        )
    }

    #[test]
    fn a_refused_command_says_what_failed_and_why() {
        let cases = [
            (
                "SetCurrentProgramScene",
                None,
                "Couldn't switch the scene: synthetic",
            ),
            ("SetInputMute", None, "Couldn't change the mute: synthetic"),
            (
                "StartStream",
                Some(Output::Stream),
                "Couldn't start the stream: synthetic",
            ),
            (
                "StopStream",
                Some(Output::Stream),
                "Couldn't end the stream: synthetic",
            ),
            (
                "StartRecord",
                Some(Output::Record),
                "Couldn't start the recording: synthetic",
            ),
            (
                "StopRecord",
                Some(Output::Record),
                "Couldn't stop the recording: synthetic",
            ),
        ];
        for (kind, output, message) in cases {
            let status = json!({"result":false,"code":205,"comment":"synthetic"});
            let message = message.to_owned();
            assert_eq!(reply(kind, status), Incoming::Refused { output, message });
            assert_eq!(
                reply(kind, json!({"result":true,"code":100})),
                Incoming::Accepted
            );
        }
    }

    #[test]
    fn a_refusal_without_a_comment_is_named_by_its_code() {
        for (code, why) in [
            (207, "OBS isn't ready, try again"),
            (500, "it's already running"),
            (501, "it isn't running"),
            (703, "OBS error 703"),
        ] {
            for status in [
                json!({"result":false,"code":code}),
                json!({"result":false,"code":code,"comment":""}),
            ] {
                let Incoming::Refused { message, .. } = reply("StopStream", status) else {
                    panic!("not a refusal: {code}");
                };
                assert_eq!(message, format!("Couldn't end the stream: {why}"));
            }
        }
    }

    #[test]
    fn program_scene_and_mute_events() {
        assert_eq!(
            event(
                "CurrentProgramSceneChanged",
                json!({"sceneName":"Scene Two","sceneUuid":"u"})
            ),
            Incoming::ProgramScene("Scene Two".into())
        );
        assert_eq!(
            event("CurrentProgramSceneChanged", json!({})),
            Incoming::Ignored
        );
        assert_eq!(
            event(
                "InputMuteStateChanged",
                json!({"inputName":"Mic Placeholder","inputUuid":"u","inputMuted":true})
            ),
            Incoming::Muted {
                input: "Mic Placeholder".into(),
                muted: true
            }
        );
        assert_eq!(
            event(
                "InputMuteStateChanged",
                json!({"inputName":"Mic Placeholder"})
            ),
            Incoming::Ignored
        );
        assert_eq!(
            event("InputMuteStateChanged", json!({"inputMuted":false})),
            Incoming::Ignored
        );
    }

    #[test]
    fn structural_change_events() {
        assert_eq!(
            event(
                "CurrentSceneCollectionChanged",
                json!({"sceneCollectionName":"Placeholder"})
            ),
            Incoming::CollectionChanged
        );
        for kind in ["SceneListChanged", "SceneNameChanged"] {
            assert_eq!(event(kind, json!({})), Incoming::ScenesChanged, "{kind}");
        }
        for kind in ["InputCreated", "InputRemoved", "InputNameChanged"] {
            assert_eq!(event(kind, json!({})), Incoming::InputsChanged, "{kind}");
        }
        assert_eq!(event("CustomEvent", json!({})), Incoming::Ignored);
    }

    #[test]
    fn scene_list_is_top_first_with_the_program_scene() {
        // obs-websocket lists the bottom scene first with sceneIndex 0.
        let data = json!({"currentProgramSceneName":"Scene Two","currentPreviewSceneName":null,
            "scenes":[{"sceneIndex":0,"sceneName":"Scene Three","sceneUuid":"c"},
                {"sceneIndex":2,"sceneName":"Scene One","sceneUuid":"a"},
                {"sceneIndex":1,"sceneName":"Scene Two","sceneUuid":"b"},
                {"sceneName":"No Index"},{"sceneIndex":3}]});
        assert_eq!(
            response("GetSceneList", "x", data),
            Incoming::SceneList {
                scenes: vec!["Scene One".into(), "Scene Two".into(), "Scene Three".into()],
                program: Some("Scene Two".into()),
            }
        );
        assert_eq!(
            response("GetSceneList", "x", json!({})),
            Incoming::SceneList {
                scenes: vec![],
                program: None
            }
        );
    }

    #[test]
    fn special_inputs_and_their_mute_state() {
        assert_eq!(
            response(
                "GetSpecialInputs",
                "x",
                json!({"desktop1":"Desktop Placeholder","desktop2":null,"mic1":"Mic Placeholder","mic2":null})
            ),
            Incoming::SpecialInputs {
                mic: Some("Mic Placeholder".into()),
                desktop: Some("Desktop Placeholder".into()),
            }
        );
        assert_eq!(
            response(
                "GetSpecialInputs",
                "x",
                json!({"desktop1":null,"mic1":null})
            ),
            Incoming::SpecialInputs {
                mic: None,
                desktop: None
            }
        );
        let id = parse(&input_mute_request("Mic: Placeholder"))["d"]["requestId"].clone();
        assert_eq!(
            response(
                "GetInputMute",
                id.as_str().unwrap(),
                json!({"inputMuted":true})
            ),
            Incoming::Muted {
                input: "Mic: Placeholder".into(),
                muted: true
            }
        );
        assert_eq!(
            response("GetInputMute", "other-client", json!({"inputMuted":true})),
            Incoming::Ignored
        );
        assert_eq!(
            response("GetInputMute", id.as_str().unwrap(), json!({})),
            Incoming::Ignored
        );
    }

    #[test]
    fn stream_record_and_stats_responses() {
        let data = json!({"outputActive":true,"outputReconnecting":false,"outputTimecode":"00:01:00.000",
            "outputDuration":60000,"outputCongestion":0.0,"outputBytes":4500000,
            "outputSkippedFrames":3,"outputTotalFrames":3600});
        assert_eq!(
            response("GetStreamStatus", "x", data),
            Incoming::StreamStatus(StreamStatus {
                number: 0,
                active: true,
                reconnecting: false,
                bytes: 4_500_000.0,
                duration_ms: 60_000.0,
                skipped_frames: 3.0,
                total_frames: 3600.0,
            })
        );
        assert_eq!(
            response("GetStreamStatus", "x", json!({"outputActive":false})),
            Incoming::StreamStatus(StreamStatus::default())
        );
        assert_eq!(
            response("GetStreamStatus", "x", json!({})),
            Incoming::Ignored
        );
        for active in [true, false] {
            assert_eq!(
                response(
                    "GetRecordStatus",
                    "x",
                    json!({"outputActive":active,"outputPaused":false})
                ),
                Incoming::RecordStatus(active)
            );
        }
        assert_eq!(
            response("GetRecordStatus", "x", json!({})),
            Incoming::Ignored
        );
        assert_eq!(
            response(
                "GetStats",
                "x",
                json!({"cpuUsage":12.5,"memoryUsage":300.0,"activeFps":60.0,
                "averageFrameRenderTime":2.25,"renderSkippedFrames":6,"renderTotalFrames":1200,
                "outputSkippedFrames":0,"outputTotalFrames":1200})
            ),
            Incoming::Stats(Stats {
                cpu_pct: 12.5,
                render_ms: 2.25,
                render_skipped_frames: 6.0,
                render_total_frames: 1200.0,
            })
        );
    }

    #[test]
    fn failed_and_unknown_responses_are_ignored() {
        let failed = json!({"op":7,"d":{"requestType":"GetStreamStatus","requestId":"x",
            "requestStatus":{"result":false,"code":204}}});
        assert_eq!(parse_incoming(&failed.to_string()), Incoming::Ignored);
        assert_eq!(
            response("SetStudioModeEnabled", "x", json!({})),
            Incoming::Ignored
        );
        let untyped = json!({"op":7,"d":{"requestStatus":{"result":true}}});
        assert_eq!(parse_incoming(&untyped.to_string()), Incoming::Ignored);
    }

    #[test]
    fn a_failed_read_that_needs_asking_again_is_told_apart() {
        for kind in [
            "GetSceneList",
            "GetSpecialInputs",
            "GetInputMute",
            "GetStreamStatus",
            "GetRecordStatus",
            "GetStats",
        ] {
            let failed = |code: u64| reply(kind, json!({"result":false,"code":code}));
            assert_eq!(failed(207), Incoming::ReadFailed, "{kind}");
        }
        // Nothing else asks for these again, whatever the failure was.
        for kind in ["GetSceneList", "GetSpecialInputs", "GetInputMute"] {
            assert_eq!(
                reply(kind, json!({"result":false,"code":600})),
                Incoming::ReadFailed,
                "{kind}"
            );
        }
        // These are asked for again with every sample.
        for kind in ["GetStreamStatus", "GetRecordStatus", "GetStats"] {
            assert_eq!(
                reply(kind, json!({"result":false,"code":600})),
                Incoming::Ignored,
                "{kind}"
            );
        }
    }

    #[test]
    fn junk_is_ignored() {
        for text in [
            "",
            "not json",
            "[]",
            r#"{"op":"0"}"#,
            r#"{"op":9,"d":{}}"#,
            r#"{"op":5,"d":{}}"#,
        ] {
            assert_eq!(parse_incoming(text), Incoming::Ignored, "{text}");
        }
    }

    #[test]
    fn identify_subscribes_to_general_config_scenes_inputs_and_outputs() {
        assert_eq!(EVENT_SUBSCRIPTIONS, 1 + 2 + 4 + 8 + 64);
        let msg = parse(&identify(None, None));
        assert_eq!(msg["op"], 1);
        assert_eq!(msg["d"]["rpcVersion"], RPC_VERSION);
        assert_eq!(msg["d"]["eventSubscriptions"], 79);
        assert!(msg["d"].get("authentication").is_none());
        // A password the server did not ask for is not sent.
        let unasked = parse(&identify(Some("synthetic-password"), None));
        assert!(unasked["d"].get("authentication").is_none());
    }

    #[test]
    fn identify_with_authentication() {
        let msg = parse(&identify(Some("synthetic-password"), Some(&challenge())));
        assert_eq!(msg["op"], 1);
        assert_eq!(msg["d"]["eventSubscriptions"], 79);
        assert_eq!(
            msg["d"]["authentication"],
            "/Sx6qoKgtsNiZXK0LdvlJ/1JoH0HCWJh68/9dARmv6I="
        );
    }

    #[test]
    fn identify_when_asked_but_no_password_is_known() {
        let msg = parse(&identify(None, Some(&challenge())));
        assert!(msg["d"].get("authentication").is_none());
    }

    #[test]
    fn a_stream_status_answer_carries_its_requests_number() {
        for number in [0, 7, u64::MAX] {
            let request = parse(&stream_status_request(number));
            assert_eq!(request["d"]["requestType"], "GetStreamStatus");
            let id = request["d"]["requestId"].as_str().unwrap();
            assert_eq!(
                response("GetStreamStatus", id, json!({"outputActive":false})),
                Incoming::StreamStatus(StreamStatus {
                    number,
                    ..StreamStatus::default()
                })
            );
        }
    }

    #[test]
    fn plain_request_shape() {
        let msg = parse(&request("GetSceneList"));
        assert_eq!(msg["op"], 6);
        assert_eq!(msg["d"]["requestType"], "GetSceneList");
        assert!(
            msg["d"]["requestId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        );
        assert!(msg["d"].get("requestData").is_none());
    }

    #[test]
    fn input_mute_request_names_the_input() {
        let msg = parse(&input_mute_request("Mic Placeholder"));
        assert_eq!(msg["op"], 6);
        assert_eq!(msg["d"]["requestType"], "GetInputMute");
        assert_eq!(
            msg["d"]["requestData"],
            json!({"inputName":"Mic Placeholder"})
        );
    }

    #[test]
    fn command_requests() {
        let cases = [
            (
                Command::SetScene("Scene Two".into()),
                "SetCurrentProgramScene",
                Some(json!({"sceneName":"Scene Two"})),
            ),
            (
                Command::SetMute {
                    input: "Mic Placeholder".into(),
                    muted: true,
                },
                "SetInputMute",
                Some(json!({"inputName":"Mic Placeholder","inputMuted":true})),
            ),
            (Command::Stream(true), "StartStream", None),
            (Command::Stream(false), "StopStream", None),
            (Command::Record(true), "StartRecord", None),
            (Command::Record(false), "StopRecord", None),
        ];
        for (command, kind, data) in cases {
            let msg = parse(&command_request(&command));
            assert_eq!(msg["op"], 6, "{command:?}");
            assert_eq!(msg["d"]["requestType"], kind);
            assert!(
                msg["d"]["requestId"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
            );
            assert_eq!(msg["d"].get("requestData").cloned(), data, "{command:?}");
        }
    }

    #[test]
    fn health_samples_stats_and_both_output_states() {
        assert_eq!(
            types(&health_requests(0)),
            ["GetStats", "GetStreamStatus", "GetRecordStatus"]
        );
    }

    #[test]
    fn a_reread_is_the_full_read_and_the_sample_with_one_stream_status() {
        // Two stream samples in one tick would measure a bitrate over no time.
        assert_eq!(
            types(&reread_requests(0)),
            [
                "GetSceneList",
                "GetSpecialInputs",
                "GetStreamStatus",
                "GetRecordStatus",
                "GetStats"
            ]
        );
    }

    #[test]
    fn the_full_read_covers_scenes_inputs_and_outputs() {
        assert_eq!(
            types(&full_read(0)),
            [
                "GetSceneList",
                "GetSpecialInputs",
                "GetStreamStatus",
                "GetRecordStatus"
            ]
        );
    }

    #[test]
    fn special_inputs_ask_for_the_mute_state_of_each_present_input() {
        let both = follow_ups(&Incoming::SpecialInputs {
            mic: Some("Mic Placeholder".into()),
            desktop: Some("Desktop Placeholder".into()),
        });
        let names: Vec<Value> = both
            .iter()
            .map(|r| parse(r)["d"]["requestData"]["inputName"].clone())
            .collect();
        assert_eq!(types(&both), ["GetInputMute", "GetInputMute"]);
        assert_eq!(
            names,
            [json!("Mic Placeholder"), json!("Desktop Placeholder")]
        );
        let desktop_only = follow_ups(&Incoming::SpecialInputs {
            mic: None,
            desktop: Some("Desktop Placeholder".into()),
        });
        assert_eq!(
            parse(&desktop_only[0])["d"]["requestData"]["inputName"],
            "Desktop Placeholder"
        );
        assert_eq!(desktop_only.len(), 1);
        let none = Incoming::SpecialInputs {
            mic: None,
            desktop: None,
        };
        assert!(follow_ups(&none).is_empty());
    }

    #[test]
    fn structural_changes_re_read() {
        assert_eq!(
            types(&follow_ups(&Incoming::CollectionChanged)),
            ["GetSceneList", "GetSpecialInputs"]
        );
        assert_eq!(
            types(&follow_ups(&Incoming::ScenesChanged)),
            ["GetSceneList"]
        );
        assert_eq!(
            types(&follow_ups(&Incoming::InputsChanged)),
            ["GetSpecialInputs"]
        );
    }

    #[test]
    fn state_news_needs_no_follow_up() {
        let quiet = [
            Incoming::Hello(None),
            Incoming::ProgramScene("Scene One".into()),
            Incoming::Streaming(true),
            Incoming::Reconnecting,
            Incoming::Recording(true),
            Incoming::RecordStatus(true),
            Incoming::ReadFailed,
            Incoming::Muted {
                input: "Mic Placeholder".into(),
                muted: false,
            },
            Incoming::StreamStatus(StreamStatus::default()),
            Incoming::Stats(Stats::default()),
            Incoming::SceneList {
                scenes: vec![],
                program: None,
            },
            Incoming::Ignored,
        ];
        for incoming in quiet {
            assert!(follow_ups(&incoming).is_empty(), "{incoming:?}");
        }
    }
}
