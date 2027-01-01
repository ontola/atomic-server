import type { Page } from '@playwright/test';
import { FRONTEND_URL } from './test-utils';
import { configureManagedPortal } from './managed-test-utils';

type StoredObject = {
  object_id: string;
  object_key: string;
  kind: string;
  size_bytes: number;
  key_epoch: number;
  lane_device_pubkey: string | null;
  segment: number | null;
  content_hash: string | null;
  confirmed: boolean;
  body?: Buffer;
};

type Checkpoint = {
  id: string;
  checkpoint_n: number;
  checkpoint_object_id: string;
  coverage: Record<string, number>;
  created_at: number;
};

type Vault = {
  enrollment: Record<string, unknown> & {
    drive_subject: string;
    used_bytes: number;
    last_backup_at: number | null;
  };
  key?: string;
  objects: Map<string, StoredObject>;
  checkpoints: Checkpoint[];
};

const pad = (n = 0) => String(n).padStart(6, '0');

/**
 * An account service with a Cloud Vault that keeps what it is given, so a
 * backup made by the real app can be restored by the real app. Pages that
 * share one instance are devices of one account.
 */
export class MockVault {
  /** Answer 503 to this step, as an unreachable service or storage would. */
  failing: 'enroll' | 'put' | null = null;

  /** The identity the account is linked to, once the app linked one. */
  private agentLink: { agent_subject: string } | null = null;
  private readonly vaults = new Map<string, Vault>();
  private readonly origin = new URL(FRONTEND_URL).origin;

  constructor(private readonly email = 'vault-test@example.com') {}

  /** Before the page's first navigation. */
  async attach(page: Page): Promise<void> {
    await configureManagedPortal(page, FRONTEND_URL);
    await page.route(
      url => url.origin === this.origin && url.pathname.startsWith('/api/'),
      async route => {
        const request = route.request();
        const url = new URL(request.url());
        const answer = this.handle(
          url.pathname.slice('/api'.length),
          request.method(),
          url.searchParams,
          request.postDataBuffer(),
        );

        if (answer === undefined) await route.fulfill({ status: 204 });
        else if (answer instanceof Buffer)
          await route.fulfill({
            body: answer,
            contentType: 'application/octet-stream',
          });
        else if (typeof answer === 'number')
          await route.fulfill({ status: answer, json: { error: 'Test' } });
        else await route.fulfill({ json: answer });
      },
    );
  }

  /** Stored objects of a drive, for assertions. */
  stored(drive: string, kind?: string): StoredObject[] {
    const vault = [...this.vaults.values()].find(
      v => v.enrollment.drive_subject === drive,
    );

    return vault ? this.confirmed(vault, kind) : [];
  }

  private confirmed(vault: Vault, kind?: string): StoredObject[] {
    return [...vault.objects.values()]
      .filter(o => o.confirmed && (!kind || o.kind === kind))
      .sort((a, b) => (a.object_key < b.object_key ? -1 : 1));
  }

  private handle(
    path: string,
    method: string,
    query: URLSearchParams,
    body: Buffer | null,
  ): object | number | null | undefined {
    const json = <T>() => JSON.parse(body?.toString() || '{}') as T;

    if (path === '/me') return { email: this.email, fresh_sign_in: true };
    if (path === '/recovery-secret') return undefined;

    if (path === '/agent-link/challenge') {
      const { agent_subject } = json<{ agent_subject: string }>();
      this.agentLink = { agent_subject };

      return { agent_subject, nonce: 'nonce', challenge: 'link' };
    }

    if (path === '/agent-link') return this.agentLink;
    if (path === '/drives/catalog') return { drives: [], removed: [] };
    if (path === '/cloud-vault/eligibility') return { can_enroll: true };
    if (path === '/cloud-vault/drives')
      return [...this.vaults.values()].map(v => v.enrollment);

    if (path === '/cloud-vault/drive-status') {
      const vault = [...this.vaults.values()].find(
        v => v.enrollment.drive_subject === query.get('drive'),
      );

      return vault
        ? {
            enabled: true,
            is_yours: true,
            suspended: false,
            last_backup_at: vault.enrollment.last_backup_at,
            backed_up_by: null,
          }
        : { enabled: false };
    }

    if (path === '/cloud-vault/enroll') {
      if (this.failing === 'enroll') return 503;

      return { enrollment: this.enroll(json<{ drive_subject: string }>()) };
    }

    const [, pseudonym, action, id] =
      path.match(/^\/cloud-vault\/([^/]+)\/([^/]+)(?:\/(.+))?$/) ?? [];
    const vault = this.vaults.get(pseudonym);

    return vault
      ? this.handleVault(vault, pseudonym, action, method, body, id)
      : [];
  }

  private enroll({ drive_subject }: { drive_subject: string }) {
    const known = [...this.vaults.values()].find(
      v => v.enrollment.drive_subject === drive_subject,
    );
    if (known) return known.enrollment;

    const id = `vault${this.vaults.size}`;
    const enrollment = {
      id,
      drive_subject,
      drive_pseudonym: id,
      status: 'active',
      used_bytes: 0,
      quota_bytes: 1024 ** 3,
      last_backup_at: null,
      key_epoch: 1,
    };
    this.vaults.set(id, { enrollment, objects: new Map(), checkpoints: [] });

    return enrollment;
  }

  private handleVault(
    vault: Vault,
    pseudonym: string,
    action: string,
    method: string,
    body: Buffer | null,
    id?: string,
  ): object | number | undefined {
    const json = <T>() => JSON.parse(body?.toString() || '{}') as T;

    switch (action) {
      case 'key':
        if (method === 'PUT') {
          vault.key = json<{ envelope: string }>().envelope;

          return {};
        }

        return vault.key ? { envelope: vault.key, key_epoch: 1 } : undefined;

      case 'state': {
        const lanes: Record<string, number> = {};
        for (const o of this.confirmed(vault, 'pack'))
          lanes[o.lane_device_pubkey!] = Math.max(
            lanes[o.lane_device_pubkey!] ?? 0,
            o.segment!,
          );

        return {
          enrollment: vault.enrollment,
          lanes,
          checkpoints: vault.checkpoints,
          pending_uploads: 0,
          confirmed_objects: this.confirmed(vault).length,
        };
      }

      case 'usage':
        return {
          used_bytes: vault.enrollment.used_bytes,
          quota_bytes: 1024 ** 3,
          by_kind: [],
          reclaimable_bytes: 0,
          reclaimable_objects: 0,
          undo_window_bytes: 0,
          undo_window_objects: 0,
          pending_bytes: 0,
          unaccounted_bytes: 0,
          snapshots: vault.checkpoints.toReversed().map((c, i) => ({
            id: c.id,
            created_at: c.created_at,
            bytes: vault.objects.get(c.checkpoint_object_id)!.size_bytes,
            is_latest: i === 0,
          })),
        };

      case 'objects':
        return this.confirmed(vault).map(({ body: _, ...object }) => object);

      case 'upload-urls': {
        const { objects } = json<{
          objects: Array<{
            kind: string;
            size_bytes: number;
            checkpoint_n?: number;
            lane_device_pubkey?: string;
            segment?: number;
            content_hash?: string;
            chunk_index?: number;
          }>;
        }>();

        return {
          uploads: objects.map(o => {
            const key = {
              checkpoint: `checkpoints/ckpt-${pad(o.checkpoint_n)}.loro`,
              pack: `lanes/${o.lane_device_pubkey}/seg-${pad(o.segment)}.pack`,
              blob: `blobs/${o.content_hash}/${pad(o.chunk_index)}`,
            }[o.kind]!;
            const known = vault.objects.get(key);

            if (!known?.confirmed)
              vault.objects.set(key, {
                object_id: key,
                object_key: `vault/${pseudonym}/${key}`,
                kind: o.kind,
                size_bytes: o.size_bytes,
                key_epoch: 1,
                lane_device_pubkey: o.lane_device_pubkey ?? null,
                segment: o.segment ?? null,
                content_hash: o.content_hash ?? null,
                confirmed: false,
              });

            return {
              object_id: key,
              object_key: `vault/${pseudonym}/${key}`,
              url: this.storageUrl(pseudonym, key),
              method: 'PUT',
              headers: [],
              size_bytes: o.size_bytes,
              already_stored: !!known?.confirmed,
            };
          }),
        };
      }

      // Object storage.
      case 'storage': {
        const object = vault.objects.get(id!);

        if (method === 'GET') return object?.body ?? 404;
        if (this.failing === 'put') return 503;
        object!.body = body ?? undefined;

        return {};
      }

      case 'confirm-upload':
        for (const { object_id } of json<{
          confirmations: Array<{ object_id: string }>;
        }>().confirmations) {
          const object = vault.objects.get(object_id)!;
          object.confirmed = true;
          vault.enrollment.used_bytes += object.size_bytes;
        }

        vault.enrollment.last_backup_at = Math.floor(Date.now() / 1000);

        return {};

      case 'checkpoint': {
        const checkpoint = json<Omit<Checkpoint, 'id' | 'created_at'>>();
        vault.checkpoints.push({
          ...checkpoint,
          id: `snap-${checkpoint.checkpoint_n}`,
          created_at: Math.floor(Date.now() / 1000),
        });

        return {};
      }

      case 'download-urls':
        return {
          downloads: json<{ object_ids: string[] }>().object_ids.map(key => ({
            object_id: key,
            object_key: `vault/${pseudonym}/${key}`,
            url: this.storageUrl(pseudonym, key),
          })),
        };

      default:
        return [];
    }
  }

  private storageUrl(pseudonym: string, key: string): string {
    return `${this.origin}/api/cloud-vault/${pseudonym}/storage/${key}`;
  }
}
