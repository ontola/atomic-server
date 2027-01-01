/// A working Atomic Data `Store` for Flutter apps, backed by the Rust
/// `atomic_lib` node (local database, signed commits, search, server sync).
///
/// See the README for the five-line start.
library;

export 'src/settings_backend.dart' show AtomicAccountButton, AtomicNodeSettings, openInviteLink;
export 'src/account_session.dart' show SecureAccountSessionStore;
export 'src/agent_secrets.dart'
    show
        AgentSecretStore,
        ArchivedAgents,
        SecureAgentSecrets,
        MemoryAgentSecrets,
        sameAgent;
export 'src/atomic_flutter.dart'
    show AtomicFlutter, AtomicNode, AtomicParts, acceptInviteOn;
export 'src/app_streams.dart' show AppStreams;
export 'src/browser_sync.dart' show BrowserSync;
export 'src/log.dart' show AtomicLog;
export 'src/shared_vault.dart' show SharedVault;
export 'bridge/api/app_stream.dart' show AppStream;
export 'bridge/api/browser_sync.dart'
    show BrowserSyncIceServer, BrowserSyncStatus;
export 'bridge/api/shared_vault.dart' show SharedVaultInfo, SharedVaultReport;
export 'src/drives.dart' show Drives, DriveInfo, DroppedDrives, BridgeDrives, drivesFromBridge;
export 'src/identity.dart' show Identity, DeviceAccount, Profile, SignIn, BridgeIdentity;
export 'src/pairing.dart' show PairingCode;
export 'src/peers.dart'
    show
        Peers,
        BridgePeers,
        KnownPeer,
        LivePeer,
        PeerEvent,
        PeerSearchStatus,
        PeerSyncResult,
        PeersSyncResult,
        knownPeersFromBridge,
        peerSyncResultFromBridge;
export 'src/server_sync.dart'
    show
        ServerSync,
        BridgeServerSync,
        HomeServerDiscovery,
        ResumeStatus,
        SyncStatus;
export 'src/sharing.dart'
    show
        Sharing,
        ShareRole,
        Access,
        InviteSigner,
        InviteAcceptor,
        InviteAcceptorVia,
        AcceptedInvite,
        InviteLink;
export 'src/init_native.dart' if (dart.library.js_interop) 'src/init_web.dart'
    show nativeLibrary;
export 'src/bridge_store_backend.dart'
    show
        BridgeStoreBackend,
        BridgeResourceApi,
        propsFromBridge,
        propsToBridge,
        storeExceptionFromBridge,
        valueFromBridge,
        valueToBridge;
export 'src/vault_backup.dart'
    show
        VaultBackup,
        VaultBackupException,
        VaultBackupState,
        VaultBackupStatus,
        VaultBackupTiming,
        VaultNode,
        VaultRequests,
        VaultRestorable,
        VaultRestored,
        sameVaultDrive;
export 'src/vault_backup_rows.dart' show VaultBackupRows, vaultBackupLines;
