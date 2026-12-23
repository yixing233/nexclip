import { randomHex } from './util.js';
import type { SignalRHub } from './signalr.js';

export interface FileOfferInput {
  fileId: string;
  fileName: string;
  size: number;
  contentHash: string;
  deviceId: string;
  deviceName: string;
  ip: string | null;
  targetDeviceIds: string[];
  transport?: 'relay' | 'lan';
  transferPort?: number | null;
}

export interface FileOfferDto {
  offerId: string;
  fileId: string;
  fileName: string;
  size: number;
  contentHash: string;
  deviceId: string;
  deviceName: string;
  ip: string | null;
  targetDeviceIds: string[];
  transport: 'relay' | 'lan';
  transferPort: number | null;
  createdAt: string;
  expiresAt: string;
}

interface StoredOffer {
  offer: FileOfferDto;
  expiresAtMs: number;
  transferExpiresAtMs: number | null;
  userId: string | null;
  targetStates: Map<string, OfferTargetState>;
}

type OfferTargetState = 'pending' | 'accepted' | 'relaying' | 'rejected' | 'completed';

export interface CompleteOfferActor {
  userId: string | null;
  deviceId: string | null;
}

export type CompleteOfferResult = 'ok' | 'not_found' | 'forbidden' | 'invalid_state';
export type RespondOfferResult = 'accepted' | 'rejected' | 'not_found' | 'forbidden' | 'already_resolved';
export type CancelOfferResult = 'ok' | 'not_found' | 'forbidden' | 'invalid_state';
export type RelayAuthorization = 'ok' | 'not_found' | 'forbidden' | 'invalid_state';

const ACCEPTED_TRANSFER_TTL_MS = 30 * 60 * 1000;

/**
 * 文件互传信令层。只保存短期内存元数据，文件本体由设备直连或经公网 relay 流式转发。
 */
export class FileOfferService {
  private readonly offers = new Map<string, StoredOffer>();

  constructor(
    private readonly hub: SignalRHub,
    private readonly ttlSeconds: number,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: FileOfferInput, userId: string | null): FileOfferDto {
    this.sweepExpired();
    const now = this.now();
    const ttlMs = Math.max(1, Math.floor(this.ttlSeconds)) * 1000;
    const offer: FileOfferDto = {
      offerId: randomHex(16),
      fileId: input.fileId,
      fileName: input.fileName,
      size: input.size,
      contentHash: input.contentHash,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      ip: input.ip,
      targetDeviceIds: [...input.targetDeviceIds],
      transport: input.transport ?? (input.transferPort == null ? 'relay' : 'lan'),
      transferPort: input.transferPort ?? null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    const targetStates = new Map<string, OfferTargetState>(
      offer.targetDeviceIds.map((deviceId) => [deviceId.toLowerCase(), 'pending']),
    );
    this.offers.set(offer.offerId, {
      offer,
      expiresAtMs: now + ttlMs,
      transferExpiresAtMs: null,
      userId,
      targetStates,
    });
    this.hub.broadcastFileTransferOffer(offer, new Set(offer.targetDeviceIds));
    return offer;
  }

  get(offerId: string): FileOfferDto | null {
    const stored = this.offers.get(offerId);
    if (!stored || stored.expiresAtMs <= this.now() && stored.transferExpiresAtMs === null) return null;
    return stored.offer;
  }

  respond(offerId: string, actor: CompleteOfferActor, accept: boolean): RespondOfferResult {
    const stored = this.offers.get(offerId);
    if (!stored) return 'not_found';
    if (stored.expiresAtMs <= this.now()) {
      this.expirePendingTargets(offerId, stored);
      return 'not_found';
    }
    const actorDeviceId = actor.deviceId?.toLowerCase() ?? null;
    if (!actorDeviceId || !stored.targetStates.has(actorDeviceId)) return 'forbidden';
    const current = stored.targetStates.get(actorDeviceId);
    if (current !== 'pending') return 'already_resolved';
    const action = accept ? 'accepted' : 'rejected';
    stored.targetStates.set(actorDeviceId, accept ? 'accepted' : 'rejected');
    if (accept) stored.transferExpiresAtMs = this.now() + ACCEPTED_TRANSFER_TTL_MS;
    this.hub.broadcastFileOfferResponded(
      stored.offer.offerId,
      stored.offer.fileId,
      action,
      stored.offer.deviceId,
      actorDeviceId,
    );
    if ([...stored.targetStates.values()].every((state) => state === 'rejected')) {
      this.offers.delete(offerId);
    }
    return action;
  }

  complete(offerId: string, actor: CompleteOfferActor, targetDeviceId?: string | null): CompleteOfferResult {
    const stored = this.offers.get(offerId);
    if (!stored) return 'not_found';
    if (stored.transferExpiresAtMs !== null && stored.transferExpiresAtMs <= this.now()) {
      this.offers.delete(offerId);
      return 'not_found';
    }
    const actorDeviceId = actor.deviceId?.toLowerCase() ?? null;
    const sameUser = Boolean(stored.userId && actor.userId === stored.userId);
    const sender = Boolean(actorDeviceId && stored.offer.deviceId.toLowerCase() === actorDeviceId);
    const target = Boolean(actorDeviceId && stored.offer.targetDeviceIds.some(id => id.toLowerCase() === actorDeviceId));
    if (!sameUser && !sender && !target) return 'forbidden';
    const completedTarget = (targetDeviceId ?? (target ? actorDeviceId : null))?.toLowerCase() ?? null;
    if (!completedTarget || !stored.targetStates.has(completedTarget)) return 'forbidden';
    const targetState = stored.targetStates.get(completedTarget);
    if (stored.offer.transport === 'relay' && actorDeviceId !== completedTarget) return 'forbidden';
    if (targetState === 'completed') return 'ok';
    if (targetState !== 'accepted' && targetState !== 'relaying') return 'invalid_state';
    stored.targetStates.set(completedTarget, 'completed');
    return 'ok';
  }

  cancel(offerId: string, actor: CompleteOfferActor, targetDeviceId?: string | null): CancelOfferResult {
    const stored = this.offers.get(offerId);
    if (!stored) return 'not_found';
    const actorDeviceId = actor.deviceId?.toLowerCase() ?? null;
    const sameUser = Boolean(stored.userId && actor.userId === stored.userId);
    const sender = Boolean(actorDeviceId && stored.offer.deviceId.toLowerCase() === actorDeviceId);
    const target = Boolean(actorDeviceId && stored.offer.targetDeviceIds.some(id => id.toLowerCase() === actorDeviceId));
    if (!sameUser && !sender && !target) return 'forbidden';

    const requestedTarget = targetDeviceId?.trim().toLowerCase() || null;
    if (requestedTarget && !stored.targetStates.has(requestedTarget)) return 'forbidden';
    if (requestedTarget && !sender && requestedTarget !== actorDeviceId) return 'forbidden';

    const targets = requestedTarget
      ? [requestedTarget]
      : (sender
        ? [...stored.targetStates.keys()]
        : (actorDeviceId ? [actorDeviceId] : []));
    let changed = false;
    for (const targetId of targets) {
      const state = stored.targetStates.get(targetId);
      if (state !== 'pending' && state !== 'accepted' && state !== 'relaying') continue;
      stored.targetStates.set(targetId, 'rejected');
      changed = true;
      // Sender cancellation is pushed to the target so its pending dialog/receive task closes promptly.
      const recipient = sender ? targetId : stored.offer.deviceId;
      const responder = sender ? stored.offer.deviceId : targetId;
      this.hub.broadcastFileOfferResponded(
        stored.offer.offerId,
        stored.offer.fileId,
        'cancelled',
        recipient,
        responder,
      );
    }
    if (!changed) return 'invalid_state';
    if ([...stored.targetStates.values()].every(state => state === 'rejected' || state === 'completed')) {
      this.offers.delete(offerId);
    }
    return 'ok';
  }

  isCompleted(offerId: string, targetDeviceId: string): boolean {
    const stored = this.offers.get(offerId);
    return stored?.targetStates.get(targetDeviceId.toLowerCase()) === 'completed';
  }

  authorizeRelay(offerId: string, deviceId: string | null, targetDeviceId: string, direction: 'send' | 'receive'): RelayAuthorization {
    const stored = this.offers.get(offerId);
    if (!stored) return 'not_found';
    const target = targetDeviceId.toLowerCase();
    if (!stored.targetStates.has(target)) return 'forbidden';
    const expectedDevice = direction === 'send' ? stored.offer.deviceId.toLowerCase() : target;
    if (!deviceId || deviceId.toLowerCase() !== expectedDevice) return 'forbidden';
    if (stored.offer.transport !== 'relay') return 'invalid_state';
    const state = stored.targetStates.get(target);
    if (state === 'pending') return 'invalid_state';
    if (stored.transferExpiresAtMs === null || stored.transferExpiresAtMs <= this.now()) return 'not_found';
    return state === 'accepted' || state === 'relaying' ? 'ok' : 'invalid_state';
  }

  beginRelay(offerId: string, targetDeviceId: string): boolean {
    const stored = this.offers.get(offerId);
    if (!stored || stored.transferExpiresAtMs === null || stored.transferExpiresAtMs <= this.now()) return false;
    const target = targetDeviceId.toLowerCase();
    if (stored.targetStates.get(target) !== 'accepted') return false;
    stored.targetStates.set(target, 'relaying');
    return true;
  }

  endRelay(offerId: string, targetDeviceId: string): void {
    const stored = this.offers.get(offerId);
    const target = targetDeviceId.toLowerCase();
    if (stored?.targetStates.get(target) === 'relaying') stored.targetStates.set(target, 'accepted');
  }

  sweepExpired(): number {
    const now = this.now();
    let removed = 0;
    for (const [offerId, stored] of this.offers) {
      if (stored.transferExpiresAtMs !== null && stored.transferExpiresAtMs <= now) {
        this.offers.delete(offerId);
        removed++;
        continue;
      }
      if (stored.expiresAtMs <= now) {
        this.expirePendingTargets(offerId, stored);
        if (!this.offers.has(offerId)) removed++;
      }
    }
    return removed;
  }

  private expirePendingTargets(offerId: string, stored: StoredOffer): void {
    for (const [deviceId, state] of stored.targetStates) {
      if (state !== 'pending') continue;
      stored.targetStates.set(deviceId, 'rejected');
      this.hub.broadcastFileOfferResponded(
        stored.offer.offerId,
        stored.offer.fileId,
        'rejected',
        stored.offer.deviceId,
        deviceId,
      );
    }
    if ([...stored.targetStates.values()].some((state) => state === 'accepted')) {
      stored.transferExpiresAtMs ??= this.now() + ACCEPTED_TRANSFER_TTL_MS;
    } else {
      this.offers.delete(offerId);
    }
  }
}
