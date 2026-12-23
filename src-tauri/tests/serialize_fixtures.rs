use gnosis_vpn_app_lib::settings::{Settings, SortOrder, ThemePreference, UpdateChannel};
use gnosis_vpn_app_lib::toolkit::{CheckOutcome, CheckResult, EndOfLife, Manifest, ToolkitInfo};
use gnosis_vpn_app_lib::traffic::{Bytes, CaptureStatus, Endpoint, Frame, FrameResponse};
use gnosis_vpn_app_lib::types;
use gnosis_vpn_app_lib::update_install::{InstallSnapshot, InstallStatus};
use gnosis_vpn_ipc as ipc;
use gnosis_vpn_ipc::{
    Address, ApiVersion, Balance, BalanceRecommendation, Balances, BlockReason, Capacity,
    CapacityAllocations, ChannelMaintenance, Connection, Destination, DestinationSource,
    DestinationStatus, ExitQuality, ExitTrafficFunds, ExitVersions, FundingLevel, FundingStatus,
    Geo, GeoSource, Health, Hops, KillswitchSettings, KillswitchStatus, LoadAvg, Meta, Overrides,
    Policy, ProbeResponse, ProbeState, ProbeView, QualityInput, QualityInputKind, QuickProbeCheck,
    QuickProbeResponse, QuickProbeState, RouteHealthState, RouteHealthView, RunMode,
    SetKillswitchResponse, Slots, StartupIssue, StartupIssueKind, Status, UnprobeResponse,
    WarmupStage, WorkerFailure, WxHopr, XDai,
};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

fn address() -> Address {
    Address::new([0xaa; 20])
}

fn destination() -> Destination {
    Destination {
        id: "test-exit".into(),
        meta: Meta::default(),
        geo: Some(Geo {
            country: "DE".parse().unwrap(),
            source: GeoSource::AnnouncedIp,
        }),
        address: address(),
        hops: Hops::try_from(1).unwrap(),
        gnosis_vpn_server: "172.30.0.1:8000".parse().unwrap(),
        wireguard_server: "172.30.0.1:51820".parse().unwrap(),
        source: DestinationSource::Configured,
        overrides: Overrides::default(),
    }
}

fn pinned_destination() -> Destination {
    let pinned = BTreeMap::from([("name".to_string(), "Frankfurt-1".to_string())]);
    let labels = [
        ("name".to_string(), "Frankfurt-1".to_string()),
        (
            "description".to_string(),
            "10Gbit uplink, no logs kept".to_string(),
        ),
    ];
    Destination {
        id: "pinned-exit".into(),
        meta: Meta::from_labels(labels),
        geo: None,
        source: DestinationSource::ConfiguredAndDiscovered,
        overrides: Overrides {
            configured_meta: pinned,
            configured_gnosis_vpn_server: None,
            configured_wireguard_server: None,
        },
        ..destination()
    }
}

fn health() -> Health {
    Health {
        slots: Slots {
            total: 16,
            available: 10,
            connected: 1,
        },
        load_avg: LoadAvg {
            one: 0.1,
            five: 0.2,
            fifteen: 0.3,
            nproc: 4,
        },
    }
}

fn versions() -> ExitVersions {
    ExitVersions {
        api: vec![ApiVersion::new(1)],
        server: Some(semver::Version::new(0, 7, 1)),
    }
}

fn quick_check() -> QuickProbeCheck {
    QuickProbeCheck {
        checked_at: SystemTime::UNIX_EPOCH,
        versions: versions(),
        api_version: Some(ApiVersion::new(1)),
        load: health(),
        status_rtt: Duration::from_millis(42),
    }
}

fn checked_probe() -> QuickProbeState {
    QuickProbeState::Checked(quick_check())
}

fn ready_probe() -> ProbeView {
    ProbeView {
        destination: "test-exit".into(),
        state: ProbeState::Ready,
        session_since: Some(SystemTime::UNIX_EPOCH),
        versions: Some(versions()),
        api_version: Some(ApiVersion::new(1)),
        ping_rtt: Some(Duration::from_millis(42)),
        load: Some(health()),
        checked_at: Some(SystemTime::UNIX_EPOCH),
        consecutive_failures: 0,
        last_error: None,
    }
}

fn running() -> RunMode {
    RunMode::Running {
        hopr_status: None,
        funding_status: None,
        channel_maintenance: ChannelMaintenance::Ok,
    }
}

fn balances(node: Balance<XDai>, safe: Balance<WxHopr>) -> Balances {
    Balances {
        node,
        safe,
        channels_out: vec![],
        info: ipc::NodeInfo {
            node_address: address(),
            node_peer_id: "16Uiu2HAmTest".into(),
            safe_address: address(),
        },
        capacity_allocations: None,
        ideal_balance: None,
        funding_status: None,
        pix_pool: None,
        pix_reserved: None,
    }
}

fn status_base(run_mode: RunMode) -> Status {
    Status {
        run_mode,
        destinations: vec![],
        target: None,
        connection: Connection::Disconnected,
        disconnecting: vec![],
        probes: vec![],
        pix_chunk_bytes: None,
        pix_price_per_byte: PIX_PRICE_PER_BYTE,
        recent: vec![],
        mode: ipc::Mode::Normal,
        bootstrap_available: false,
        other_vpns: vec![],
        killswitch: KillswitchStatus::default(),
    }
}

const PIX_CHUNK_BYTES: u64 = 951_644_160;
// 1 Gwei, as the balance fixture's exit traffic.
const PIX_PRICE_PER_BYTE: Balance<WxHopr> = Balance::from_wei(1_000_000_000);

fn status_with_connection(connection: Connection) -> Status {
    Status {
        target: connection.destination().cloned(),
        connection,
        pix_chunk_bytes: Some(PIX_CHUNK_BYTES),
        ..status_base(running())
    }
}

// Two chunks bought, a quarter of them spent.
fn funded_pix() -> ipc::PixChunkStats {
    ipc::PixChunkStats {
        phase: ipc::PixPhase::Funded,
        chunk_bytes: PIX_CHUNK_BYTES,
        bytes_bought: 2 * PIX_CHUNK_BYTES,
        bytes_left: Some(PIX_CHUNK_BYTES * 3 / 2),
    }
}

// What the client reports before the exit asks for the first chunk.
fn free_pix() -> ipc::PixChunkStats {
    ipc::PixChunkStats {
        phase: ipc::PixPhase::Free,
        chunk_bytes: 0,
        bytes_bought: 0,
        bytes_left: None,
    }
}

fn route_health_view(
    state: RouteHealthState,
    walked_at: Option<SystemTime>,
    quality: Option<ExitQuality>,
    quick_probe: Option<QuickProbeState>,
) -> RouteHealthView {
    RouteHealthView {
        state,
        last_error: None,
        walked_at,
        quality,
        quick_probe,
        quick_probing_since: None,
    }
}

/// Every input kind in the client's order; `checked` says whether the round trip was measured.
fn quality(score: u8, checked: bool) -> Option<ExitQuality> {
    let input = |kind, weight, value: Option<f64>| QualityInput {
        kind,
        weight,
        value,
        points: if value.is_some() { score } else { 50 },
        measured_points: value.map(|_| score),
        measured_at: None,
    };
    Some(ExitQuality {
        score,
        confidence: if checked { 60 } else { 36 },
        inputs: vec![
            input(QualityInputKind::PathValue, 36, Some(0.5)),
            input(QualityInputKind::StatusRttMs, 24, checked.then_some(180.0)),
            input(QualityInputKind::LastSessionMibPerSec, 40, None),
            input(QualityInputKind::FreeSlotsShare, 0, None),
            input(QualityInputKind::LoadPerCore, 0, None),
            input(QualityInputKind::ExitChannels, 0, None),
        ],
    })
}

fn dest_state(route_health: Option<RouteHealthView>) -> DestinationStatus {
    DestinationStatus {
        destination: destination(),
        route_health,
    }
}

fn ambiguous_candidates() -> Vec<ipc::DestinationId> {
    vec!["frankfurt-1".into(), "frankfurt-1-a4c2".into()]
}

fn write(dir: &Path, name: &str, val: &impl serde::Serialize) {
    let path = dir.join(name);
    let json = serde_json::to_string_pretty(val).expect("serialization failed");
    std::fs::write(&path, format!("{json}\n")).expect("failed to write fixture");
}

/// As the app publishes it: with the names the main window looks up.
fn write_status(dir: &Path, name: &str, status: Status) {
    write(dir, name, &types::NamedStatus::from(status));
}

// Real serde output keeps the TypeScript Zod tests honest; regenerate with `cargo test --test serialize_fixtures`.
#[test]
fn generate_fixtures() {
    let fixtures_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/services/fixtures");
    std::fs::create_dir_all(&fixtures_dir).expect("failed to create fixtures dir");

    write(
        &fixtures_dir,
        "traffic_frame.json",
        &FrameResponse {
            frame: Frame {
                window_seconds: 10,
                current_second: 42,
                observed_seconds: 10,
                // Above the listed endpoints: one-way relays are counted here but not listed.
                wire: Bytes {
                    sent: 520_000,
                    received: 5_300_000,
                },
                tunnel: Bytes {
                    sent: 90_000,
                    received: 2_500_000,
                },
                endpoints: vec![
                    Endpoint {
                        id: "9f2c4e81a07b3d56".to_string(),
                        sent: 120_000,
                        received: 4_800_000,
                        hopr_peer: false,
                        tunnel: false,
                    },
                    Endpoint {
                        id: "41d8be0c6a2f9e13".to_string(),
                        sent: 300_000,
                        received: 90_000,
                        hopr_peer: true,
                        tunnel: false,
                    },
                    Endpoint {
                        id: "c37a10f5e9d24b88".to_string(),
                        sent: 12_000,
                        received: 40_000,
                        hopr_peer: false,
                        tunnel: false,
                    },
                    Endpoint {
                        id: "0b6e93d2f1a85c47".to_string(),
                        sent: 2_400,
                        received: 6_100,
                        hopr_peer: false,
                        tunnel: false,
                    },
                    Endpoint {
                        id: "e5f07a3b28c61d94".to_string(),
                        sent: 600,
                        received: 0,
                        hopr_peer: false,
                        tunnel: false,
                    },
                    Endpoint {
                        id: "7d2a96c0e1f43b58".to_string(),
                        sent: 90_000,
                        received: 2_500_000,
                        hopr_peer: false,
                        tunnel: true,
                    },
                ],
                omitted_endpoints: 0,
            },
            capture: CaptureStatus {
                active: true,
                interface: Some("en0".to_string()),
                error: None,
                ended: None,
            },
            gap: false,
        },
    );
    // Capture never started: no endpoints, and the reason is host state.
    write(
        &fixtures_dir,
        "traffic_frame_failed.json",
        &FrameResponse {
            frame: Frame {
                window_seconds: 10,
                current_second: 0,
                observed_seconds: 0,
                wire: Bytes::default(),
                tunnel: Bytes::default(),
                endpoints: vec![],
                omitted_endpoints: 0,
            },
            capture: CaptureStatus {
                active: false,
                interface: None,
                error: Some("The Gnosis VPN service is not running".to_string()),
                ended: None,
            },
            gap: true,
        },
    );

    write_status(
        &fixtures_dir,
        "status_not_running.json",
        status_base(RunMode::NotRunning),
    );
    write_status(
        &fixtures_dir,
        "status_shutdown.json",
        status_base(RunMode::Shutdown),
    );
    write_status(
        &fixtures_dir,
        "status_init.json",
        status_base(RunMode::Init {
            issue: Some(StartupIssue {
                kind: StartupIssueKind::Unreachable,
                message: "chain error: error sending request".to_string(),
                since: SystemTime::UNIX_EPOCH,
            }),
        }),
    );
    write_status(
        &fixtures_dir,
        "status_warmup.json",
        status_base(RunMode::Warmup {
            stage: WarmupStage::WaitingForFunds,
            issue: None,
        }),
    );
    write_status(&fixtures_dir, "status_running.json", status_base(running()));
    write_status(
        &fixtures_dir,
        "status_other_vpn_active.json",
        Status {
            other_vpns: vec!["tailscale0".into()],
            ..status_base(running())
        },
    );
    write_status(
        &fixtures_dir,
        "status_running_bootstrap.json",
        Status {
            mode: ipc::Mode::Bootstrap,
            bootstrap_available: true,
            // A bootstrap exit's country comes from its announced address, like any other exit's.
            destinations: vec![DestinationStatus {
                destination: Destination {
                    id: "bootstrap-amsterdam".into(),
                    geo: Some(Geo {
                        country: "NL".parse().unwrap(),
                        source: GeoSource::AnnouncedIp,
                    }),
                    ..destination()
                },
                route_health: None,
            }],
            ..status_base(running())
        },
    );

    write_status(
        &fixtures_dir,
        "status_channel_maintenance_unavailable.json",
        status_base(RunMode::Running {
            hopr_status: None,
            funding_status: None,
            channel_maintenance: ChannelMaintenance::Unavailable {
                since: SystemTime::UNIX_EPOCH,
            },
        }),
    );

    let lockdown_settings = KillswitchSettings {
        lockdown: true,
        lan_lockdown: true,
    };
    write_status(
        &fixtures_dir,
        "status_lockdown_blocked.json",
        Status {
            killswitch: KillswitchStatus {
                policy: Policy::Blocked {
                    reason: BlockReason::Lockdown,
                },
                settings: lockdown_settings,
            },
            ..status_base(running())
        },
    );
    write_status(
        &fixtures_dir,
        "status_lockdown_reconnecting.json",
        Status {
            killswitch: KillswitchStatus {
                policy: Policy::Connecting,
                settings: lockdown_settings,
            },
            ..status_with_connection(Connection::Reconnecting {
                destination: "test-exit".into(),
                since: SystemTime::UNIX_EPOCH,
                phase: None,
                step: None,
                issue: None,
            })
        },
    );
    // No worker runs while root holds the block, so the status is root's offline one.
    write_status(
        &fixtures_dir,
        "status_blocked_reconnecting.json",
        Status {
            target: Some("test-exit".into()),
            killswitch: KillswitchStatus {
                policy: Policy::Blocked {
                    reason: BlockReason::Reconnecting,
                },
                settings: KillswitchSettings::default(),
            },
            ..status_base(RunMode::Restarting)
        },
    );
    write_status(
        &fixtures_dir,
        "status_worker_failed.json",
        Status {
            target: Some("test-exit".into()),
            killswitch: KillswitchStatus {
                policy: Policy::Blocked {
                    reason: BlockReason::WorkerFailed {
                        cause: WorkerFailure::DataUnavailable,
                    },
                },
                settings: KillswitchSettings::default(),
            },
            ..status_base(RunMode::NotRunning)
        },
    );
    write_status(
        &fixtures_dir,
        "status_state_unreadable.json",
        Status {
            killswitch: KillswitchStatus {
                policy: Policy::Blocked {
                    reason: BlockReason::StateUnreadable,
                },
                settings: KillswitchSettings::default(),
            },
            ..status_base(RunMode::NotRunning)
        },
    );
    write(
        &fixtures_dir,
        "set_killswitch.json",
        &SetKillswitchResponse::Applied {
            settings: lockdown_settings,
        },
    );
    write(
        &fixtures_dir,
        "set_killswitch_state_unreadable.json",
        &SetKillswitchResponse::StateUnreadable,
    );
    // Every cause the worker-failed banner words on its own.
    write(
        &fixtures_dir,
        "worker_failures.json",
        &[
            WorkerFailure::DataUnavailable,
            WorkerFailure::IdentityRejected,
            WorkerFailure::InvalidConfig { exit_code: 78 },
            WorkerFailure::StartFailed,
        ],
    );

    // A reconnect with no attempt in flight: the daemon holds the target and waits on route health.
    write_status(
        &fixtures_dir,
        "status_reconnect_waiting.json",
        status_with_connection(Connection::Reconnecting {
            destination: "test-exit".into(),
            since: SystemTime::UNIX_EPOCH,
            phase: None,
            step: None,
            issue: None,
        }),
    );

    write_status(
        &fixtures_dir,
        "status_preparing_safe.json",
        status_base(RunMode::PreparingSafe {
            node_address: address(),
            node_xdai: Balance::zero(),
            node_wxhopr: Balance::zero(),
            issue: None,
            balance_recommendation: None,
        }),
    );

    write_status(
        &fixtures_dir,
        "status_preparing_safe_with_recommendation.json",
        status_base(RunMode::PreparingSafe {
            node_address: address(),
            node_xdai: Balance::from_wei(10_000_000_000_000_000), // 0.01 xDAI
            node_wxhopr: Balance::from_wei(500_000_000_000_000_000), // 0.5 wxHOPR
            issue: None,
            balance_recommendation: Some(Box::new(BalanceRecommendation {
                wxhopr: Balance::from_wei(10_000_000_000_000_000_000), // 10 wxHOPR
                xdai: Balance::from_wei(100_000_000_000_000_000),      // 0.1 xDAI
                channel_stakes: Balance::from_wei(9_990_000_000_000_000_000), // 9.99 wxHOPR
                pix_pool: Balance::zero(),
                fee_to_start: Balance::from_wei(10_000_000_000_000_000), // 0.01 wxHOPR
                txs_to_start: 3,
                xdai_fee_per_tx: Balance::from_wei(100_000_000_000_000_000), // 0.1 xDAI
                topup_headroom: Balance::zero(),
                pix_top_up: Balance::zero(),
                pix_min_available: Balance::zero(),
                kept_from_data: Balance::zero(),
            })),
        }),
    );

    write_status(
        &fixtures_dir,
        "status_deploying_safe.json",
        status_base(RunMode::DeployingSafe {
            node_address: Address::new([0; 20]),
        }),
    );
    write_status(
        &fixtures_dir,
        "status_restarting.json",
        status_base(RunMode::Restarting),
    );

    // Connected while the previous exit still tears down in the background, with a ready probe.
    write_status(
        &fixtures_dir,
        "status_connected.json",
        Status {
            disconnecting: vec![ipc::Disconnecting {
                destination: "pinned-exit".into(),
                since: SystemTime::UNIX_EPOCH,
                phase: ipc::DisconnectPhase::UnregisterWg,
            }],
            probes: vec![ready_probe()],
            recent: vec!["test-exit".into(), "pinned-exit".into()],
            ..status_with_connection(Connection::Connected {
                destination: "test-exit".into(),
                since: SystemTime::UNIX_EPOCH,
                tunnel_ping_rtt: Some(Duration::from_millis(12)),
                stall: None,
                pix: Some(funded_pix()),
            })
        },
    );
    write_status(
        &fixtures_dir,
        "status_connecting.json",
        status_with_connection(Connection::Connecting {
            destination: "test-exit".into(),
            since: SystemTime::UNIX_EPOCH,
            phase: ipc::ConnectPhase::RegisterWg,
            step: ipc::ConnectStep::Securing,
            issue: None,
            pix: None,
        }),
    );
    write_status(
        &fixtures_dir,
        "status_reconnecting.json",
        status_with_connection(Connection::Reconnecting {
            destination: "test-exit".into(),
            since: SystemTime::UNIX_EPOCH,
            phase: Some(ipc::ConnectPhase::KillswitchLockdown),
            step: Some(ipc::ConnectStep::Securing),
            issue: Some(ipc::ConnectIssue {
                kind: ipc::ConnectIssueKind::RegistrationFailed {
                    reason: ipc::RegistrationFailure::Timeout,
                },
                attempts: 2,
                message: "Request timed out".to_string(),
            }),
        }),
    );
    write_status(
        &fixtures_dir,
        "status_disconnecting.json",
        Status {
            disconnecting: vec![ipc::Disconnecting {
                destination: "test-exit".into(),
                since: SystemTime::UNIX_EPOCH,
                phase: ipc::DisconnectPhase::Disconnecting,
            }],
            ..status_base(running())
        },
    );

    // Tunnel up but the data path stalled: counted ping failures short of the reconnect threshold.
    write_status(
        &fixtures_dir,
        "status_connected_stalled.json",
        status_with_connection(Connection::Connected {
            destination: "test-exit".into(),
            since: SystemTime::UNIX_EPOCH,
            tunnel_ping_rtt: Some(Duration::from_millis(12)),
            stall: Some(ipc::TunnelStall {
                since: SystemTime::UNIX_EPOCH,
                failed_pings: 2,
                reconnect_at: 3,
                awaiting_payment_since: None,
            }),
            pix: Some(free_pix()),
        }),
    );

    // A probe session that has not produced a result yet: every optional is null.
    write_status(
        &fixtures_dir,
        "status_probe_opening.json",
        Status {
            probes: vec![ProbeView {
                destination: "test-exit".into(),
                state: ProbeState::Opening,
                session_since: None,
                versions: None,
                api_version: None,
                ping_rtt: None,
                load: None,
                checked_at: None,
                consecutive_failures: 2,
                last_error: Some("timeout".to_string()),
            }],
            ..status_base(running())
        },
    );

    // One DestinationStatus per RouteHealthState/QuickProbeState variant, with and without a path, in one fixture.
    let mut walk_timed_out = route_health_view(
        RouteHealthState::NoRoute,
        Some(SystemTime::UNIX_EPOCH),
        None,
        None,
    );
    walk_timed_out.last_error = Some("walk timed out".to_string());
    let route_health_variants = vec![
        dest_state(Some(route_health_view(
            RouteHealthState::Ready,
            Some(SystemTime::UNIX_EPOCH),
            quality(92, true),
            Some(checked_probe()),
        ))),
        // A first quick probe runs.
        dest_state(Some(RouteHealthView {
            quick_probing_since: Some(SystemTime::UNIX_EPOCH),
            ..route_health_view(
                RouteHealthState::Routable,
                Some(SystemTime::UNIX_EPOCH),
                quality(75, false),
                None,
            )
        })),
        dest_state(Some(walk_timed_out)),
        // Not walked yet.
        dest_state(Some(route_health_view(
            RouteHealthState::NoRoute,
            None,
            None,
            None,
        ))),
        dest_state(Some(route_health_view(
            RouteHealthState::NotAllowed,
            None,
            None,
            None,
        ))),
        dest_state(Some(route_health_view(
            RouteHealthState::Incompatible {
                offered: vec![ApiVersion::new(2)],
            },
            Some(SystemTime::UNIX_EPOCH),
            None,
            Some(QuickProbeState::Failed {
                checked_at: SystemTime::UNIX_EPOCH,
                error: "unsupported api".to_string(),
            }),
        ))),
        dest_state(Some(route_health_view(
            RouteHealthState::CheckFailed {
                error: "opening session failed".to_string(),
            },
            Some(SystemTime::UNIX_EPOCH),
            None,
            None,
        ))),
        dest_state(Some(route_health_view(
            RouteHealthState::Full,
            Some(SystemTime::UNIX_EPOCH),
            None,
            None,
        ))),
        dest_state(Some(route_health_view(
            RouteHealthState::Probing,
            Some(SystemTime::UNIX_EPOCH),
            quality(80, false),
            None,
        ))),
        dest_state(None),
        DestinationStatus {
            destination: pinned_destination(),
            route_health: None,
        },
        // A re-check keeps what the previous one measured.
        dest_state(Some(RouteHealthView {
            quick_probing_since: Some(SystemTime::UNIX_EPOCH),
            ..route_health_view(
                RouteHealthState::Routable,
                Some(SystemTime::UNIX_EPOCH),
                quality(40, true),
                Some(QuickProbeState::Checked(quick_check())),
            )
        })),
        dest_state(Some(route_health_view(
            RouteHealthState::Routable,
            Some(SystemTime::UNIX_EPOCH),
            quality(10, false),
            None,
        ))),
    ];
    write_status(
        &fixtures_dir,
        "status_route_health_variants.json",
        Status {
            destinations: route_health_variants,
            ..status_base(RunMode::NotRunning)
        },
    );

    write(
        &fixtures_dir,
        "connect_destination_not_found.json",
        &ipc::ConnectResponse::DestinationNotFound,
    );
    write(
        &fixtures_dir,
        "connect_other_vpn_active.json",
        &ipc::ConnectResponse::OtherVpnActive {
            interfaces: vec!["tailscale0".into()],
        },
    );
    write(
        &fixtures_dir,
        "connect_killswitch_failed.json",
        &ipc::ConnectResponse::KillswitchFailed {
            reason: "nft refused".into(),
        },
    );
    write(
        &fixtures_dir,
        "connect_ambiguous.json",
        &ipc::ConnectResponse::DestinationAmbiguous {
            candidates: ambiguous_candidates(),
        },
    );
    write(
        &fixtures_dir,
        "connect_connecting.json",
        &ipc::ConnectResponse::Connecting {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "connect_already_connected.json",
        &ipc::ConnectResponse::AlreadyConnected {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "connect_waiting.json",
        &ipc::ConnectResponse::WaitingToConnect {
            destination: Box::new(destination()),
            route_health: RouteHealthState::Routable,
        },
    );
    write(
        &fixtures_dir,
        "connect_unable.json",
        &ipc::ConnectResponse::UnableToConnect {
            destination: Box::new(destination()),
            route_health: RouteHealthState::Incompatible {
                offered: vec![ApiVersion::new(2)],
            },
        },
    );

    write(
        &fixtures_dir,
        "disconnect_not_connected.json",
        &ipc::DisconnectResponse::NotConnected,
    );
    write(
        &fixtures_dir,
        "disconnect_disconnecting.json",
        &ipc::DisconnectResponse::Disconnecting {
            destination: Box::new(destination()),
        },
    );

    write(
        &fixtures_dir,
        "probe_probing.json",
        &ProbeResponse::Probing {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "probe_replaced.json",
        &ProbeResponse::Replaced {
            destination: Box::new(destination()),
            previous: Box::new(pinned_destination()),
        },
    );
    write(
        &fixtures_dir,
        "probe_already_probing.json",
        &ProbeResponse::AlreadyProbing {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "probe_unable.json",
        &ProbeResponse::UnableToProbe {
            destination: Box::new(destination()),
            route_health: RouteHealthState::NoRoute,
        },
    );
    write(
        &fixtures_dir,
        "probe_not_ready.json",
        &ProbeResponse::NotReady,
    );
    write(
        &fixtures_dir,
        "probe_destination_not_found.json",
        &ProbeResponse::DestinationNotFound,
    );
    write(
        &fixtures_dir,
        "probe_ambiguous.json",
        &ProbeResponse::DestinationAmbiguous {
            candidates: ambiguous_candidates(),
        },
    );

    write(
        &fixtures_dir,
        "unprobe_closing.json",
        &UnprobeResponse::Closing {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "unprobe_in_use.json",
        &UnprobeResponse::InUse {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "unprobe_not_probing.json",
        &UnprobeResponse::NotProbing,
    );

    write(
        &fixtures_dir,
        "quick_probe_checking.json",
        &QuickProbeResponse::Checking {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "quick_probe_unable.json",
        &QuickProbeResponse::UnableToProbe {
            destination: Box::new(destination()),
            route_health: RouteHealthState::NotAllowed,
        },
    );
    write(
        &fixtures_dir,
        "quick_probe_already_probing.json",
        &QuickProbeResponse::AlreadyProbing {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "quick_probe_already_checking.json",
        &QuickProbeResponse::AlreadyChecking {
            destination: Box::new(destination()),
        },
    );
    write(
        &fixtures_dir,
        "quick_probe_not_ready.json",
        &QuickProbeResponse::NotReady,
    );
    write(
        &fixtures_dir,
        "quick_probe_destination_not_found.json",
        &QuickProbeResponse::DestinationNotFound,
    );
    write(
        &fixtures_dir,
        "quick_probe_ambiguous.json",
        &QuickProbeResponse::DestinationAmbiguous {
            candidates: ambiguous_candidates(),
        },
    );

    write(
        &fixtures_dir,
        "balance_response.json",
        &types::BalanceResponse::from(balances(Balance::zero(), Balance::zero())),
    );

    let node_xdai = Balance::from_wei(30_000_000_000_000_000); // 0.03 xDAI
    let safe_wxhopr = Balance::from_wei(1_000_000_000_000_000_000); // 1 wxHOPR

    write(
        &fixtures_dir,
        "balance_response_with_issues.json",
        &types::BalanceResponse::from(Balances {
            ideal_balance: Some(BalanceRecommendation {
                wxhopr: Balance::from_wei(2_000_000_000_000_000_000), // 2 wxHOPR
                xdai: Balance::from_wei(50_000_000_000_000_000),      // 0.05 xDAI
                channel_stakes: Balance::from_wei(2_000_000_000_000_000_000), // 2 wxHOPR
                pix_pool: Balance::zero(),
                fee_to_start: Balance::zero(), // key already bound while running
                txs_to_start: 0,
                xdai_fee_per_tx: Balance::from_wei(50_000_000_000_000_000), // 0.05 xDAI
                topup_headroom: Balance::zero(),
                pix_top_up: Balance::zero(),
                pix_min_available: Balance::zero(),
                kept_from_data: Balance::zero(),
            }),
            funding_status: Some(FundingStatus {
                traffic: FundingLevel::Low,
                gas: FundingLevel::Low,
                wxhopr_deficit: Some(Balance::from_wei(31_212_254_720_000_000_000)), // 30 GiB at the PIX price, less the Safe
                xdai_deficit: Some(Balance::from_wei(20_000_000_000_000_000)),       // 0.02 xDAI
                refill_shortfall: None,
            }),
            ..balances(node_xdai, safe_wxhopr)
        }),
    );

    // Funded to the ideal, but the Safe cannot cover the next channel top-up pass.
    write(
        &fixtures_dir,
        "balance_response_with_refill_shortfall.json",
        &types::BalanceResponse::from(Balances {
            funding_status: Some(FundingStatus {
                traffic: FundingLevel::Good,
                gas: FundingLevel::Good,
                wxhopr_deficit: None,
                xdai_deficit: None,
                refill_shortfall: Some(Balance::from_wei(500_000_000_000_000_000)), // 0.5 wxHOPR
            }),
            ..balances(node_xdai, safe_wxhopr)
        }),
    );

    // One open channel, the Safe, wxHOPR on the node EOA not yet swept into the Safe, and the PIX pool.
    let capacity_allocations = CapacityAllocations {
        peer_allocations: BTreeMap::from([(
            address(),
            Capacity {
                stake: Balance::from_wei(500_000_000_000_000_000), // 0.5 wxHOPR
                expected_messages: 250,
                min_guaranteed_messages: 25,
                byte_capacity: 262_144,
            },
        )]),
        node: Capacity {
            stake: Balance::from_wei(250_000_000_000_000_000), // 0.25 wxHOPR
            expected_messages: 125,
            min_guaranteed_messages: 12,
            byte_capacity: 131_072,
        },
        safe: Capacity {
            stake: Balance::from_wei(2_000_000_000_000_000_000), // 2 wxHOPR
            expected_messages: 1000,
            min_guaranteed_messages: 100,
            byte_capacity: 1_048_576,
        },
        exit_traffic: ExitTrafficFunds {
            stake: Balance::from_wei(1_000_000_000_000_000_000), // 1 wxHOPR
            byte_capacity: 524_288,
            bytes_from_exits: 1_000_000_000, // at 1 Gwei per byte
            total_bytes_at_pix_price: 3_250_000_000, // the 3.75 wxHOPR less the 0.5 kept
            kept_from_data: Balance::from_wei(500_000_000_000_000_000),
            price_per_byte: Balance::from_wei(1_000_000_000),
        },
    };
    write(
        &fixtures_dir,
        "balance_response_with_capacity.json",
        &types::BalanceResponse::from(Balances {
            capacity_allocations: Some(capacity_allocations.clone()),
            ..balances(node_xdai, safe_wxhopr)
        }),
    );

    write(
        &fixtures_dir,
        "service_info.json",
        &ipc::InfoResponse {
            version: semver::Version::new(0, 91, 0),
            log_file: None,
            package_version: None,
            worker_log_dir: Some(PathBuf::from("/home/alice/.local/state/gnosisvpn")),
        },
    );

    write(&fixtures_dir, "settings_default.json", &Settings::default());
    write(&fixtures_dir, "settings_full.json", &full_settings());

    // update-install-status event payloads (see updateInstall.test.ts)
    write(
        &fixtures_dir,
        "install_status_downloading.json",
        &InstallStatus::Downloading { percent: None },
    );
    write(
        &fixtures_dir,
        "install_status_downloading_progress.json",
        &InstallStatus::Downloading { percent: Some(34) },
    );
    write(
        &fixtures_dir,
        "install_status_downloaded.json",
        &InstallStatus::Downloaded {
            version: "0.78.0".to_string(),
        },
    );
    write(
        &fixtures_dir,
        "install_status_installing.json",
        &InstallStatus::Installing,
    );
    write(
        &fixtures_dir,
        "install_status_completed.json",
        &InstallStatus::Completed {
            new_version: "0.78.0".to_string(),
        },
    );
    write(
        &fixtures_dir,
        "install_status_failed.json",
        &InstallStatus::Failed {
            stage: "Download".to_string(),
            error: "connection reset".to_string(),
        },
    );
    write(
        &fixtures_dir,
        "install_snapshot_idle.json",
        &InstallSnapshot {
            status: None,
            downloaded: None,
        },
    );
    // a cancelled password dialog: the download stays installable
    write(
        &fixtures_dir,
        "install_snapshot_downloaded.json",
        &InstallSnapshot {
            status: Some(InstallStatus::Failed {
                stage: "Authorization".to_string(),
                error: "Cancelled".to_string(),
            }),
            downloaded: Some("0.78.0".to_string()),
        },
    );

    // toolkit outputs as the app forwards them (see settingsStore.test.ts)
    write(
        &fixtures_dir,
        "toolkit_info.json",
        &ToolkitInfo {
            version: "0.4.0".to_string(),
            package_version: Some("0.78.0".to_string()),
        },
    );
    let manifest = fixture_manifest();
    let stable = manifest
        .channels
        .stable
        .clone()
        .expect("fixture manifest has a stable release");
    write(
        &fixtures_dir,
        "check_result_available.json",
        &CheckResult {
            channel: UpdateChannel::Stable,
            outcome: CheckOutcome::Available {
                current: "0.28.5".to_string(),
                release: Box::new(stable),
            },
            end_of_life: Some(fixture_end_of_life()),
            manifest: Some(manifest.clone()),
        },
    );
    write(
        &fixtures_dir,
        "check_result_up_to_date.json",
        &CheckResult {
            channel: UpdateChannel::Stable,
            outcome: CheckOutcome::UpToDate {
                current: "0.29.0".to_string(),
            },
            end_of_life: None,
            manifest: Some(manifest.clone()),
        },
    );
    write(
        &fixtures_dir,
        "check_result_no_release.json",
        &CheckResult {
            channel: UpdateChannel::Snapshot,
            outcome: CheckOutcome::NoReleaseForChannel {
                current: Some("2026.07.01+build.000001".to_string()),
                channel: UpdateChannel::Snapshot,
            },
            end_of_life: None,
            manifest: Some(manifest),
        },
    );
}

/// The manifest shared by the settings and check-result fixtures. Built by
/// deserializing, so it also checks the app accepts the published shape.
fn fixture_manifest() -> Manifest {
    serde_json::from_value(serde_json::json!({
        "schema_version": 2,
        "generated_at": "2026-07-06T00:00:00Z",
        "channels": {
            "stable": {
                "version": "0.29.0",
                "published_at": "2026-07-01T12:00:00Z",
                "download_url": "https://download.gnosisvpn.io/app/0.29.0.AppImage",
                "size_bytes": 123456789,
                "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "artifact_signature": "sig",
                "release_notes": "notes",
                "min_os_version": "10.15",
                "min_app_version": "0.28.0"
            },
            "snapshot": null
        }
    }))
    .expect("valid manifest fixture")
}

/// Covers the `current` of the available fixtures, as the binary would only then send it.
fn fixture_end_of_life() -> EndOfLife {
    EndOfLife {
        version: "0.28.5".to_string(),
        ends_at: "2026-10-15T00:00:00Z".to_string(),
        reason: "GnosisVPN versions up to 0.28.5 rely on legacy HOPR endpoints that are being shut down.".to_string(),
    }
}

fn full_settings() -> Settings {
    let stable = fixture_manifest()
        .channels
        .stable
        .expect("fixture manifest has a stable release");

    Settings {
        preferred_location: Some("exit-1".to_string()),
        connect_on_startup: true,
        start_minimized: true,
        update_check: true,
        exit_node_sort_order: SortOrder::Alpha,
        last_checked_at: Some(1_720_000_000_000),
        last_check_outcome: Some(CheckOutcome::Available {
            current: "0.28.5".to_string(),
            release: Box::new(stable),
        }),
        last_end_of_life: Some(fixture_end_of_life()),
        channel: Some(UpdateChannel::Snapshot),
        dismissed_update_version: Some("0.28.0".to_string()),
        installed_version: Some("0.28.5".to_string()),
        show_detailed_metrics: true,
        show_exit_cost: false,
        advanced_view: true,
        bootstrap_mode: true,
        theme: ThemePreference::Dark,
    }
}
