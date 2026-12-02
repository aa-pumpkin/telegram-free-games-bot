import {
  deduplicateGiveaways,
  isEligibleGiveaway,
  type Giveaway,
  type GiveawaySource,
  type Store,
} from '../domain/giveaway.js';
import type { Logger } from '../logger.js';
import type { Repository, StoredGiveaway } from '../database/repository.js';
import type { GiveawaySender } from '../telegram/sender.js';

export interface CurrentGames {
  giveaways: StoredGiveaway[];
  failedStores: Store[];
  fromCache: boolean;
}
interface CachedSource {
  giveaways: Giveaway[];
  fetchedAt: Date;
}
const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export class CheckService {
  private running = false;
  private readonly cache = new Map<Store, CachedSource>();
  constructor(
    private readonly sources: GiveawaySource[],
    private readonly repository: Repository,
    private readonly sender: GiveawaySender,
    private readonly logger: Logger,
    private readonly sendDelayMs: number,
    private readonly cacheTtlMs: number,
  ) {}

  async run(deliverNotifications: boolean): Promise<void> {
    if (this.running) {
      this.logger.warn('Check already in progress, skipping new run');
      return;
    }
    this.running = true;
    const started = Date.now();
    try {
      const outcomes = await Promise.allSettled(this.sources.map((source) => source.fetch()));
      let newCount = 0;
      let failedCount = 0;
      for (const [index, outcome] of outcomes.entries()) {
        const source = this.sources[index];
        if (!source) continue;
        if (outcome.status === 'rejected') {
          failedCount += 1;
          this.logger.error(
            {
              store: source.store,
              error:
                outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
            },
            'Source unavailable',
          );
          continue;
        }
        const valid = deduplicateGiveaways(outcome.value.giveaways).filter((item) =>
          isEligibleGiveaway(item),
        );
        this.cache.set(source.store, { giveaways: valid, fetchedAt: outcome.value.fetchedAt });
        try {
          const synced = await this.repository.syncStore(
            source.store,
            valid,
            outcome.value.fetchedAt,
          );
          if (!synced.bootstrapped)
            this.logger.info(
              { store: source.store, count: valid.length },
              'Initial source snapshot saved without notifications',
            );
          newCount += synced.fresh.length;
        } catch (error) {
          failedCount += 1;
          this.logger.error(
            { store: source.store, error: error instanceof Error ? error.message : String(error) },
            'Failed to save source data',
          );
        }
      }
      if (deliverNotifications)
        await this.deliver(await this.repository.notificationEligibleGiveaways());
      this.logger.info(
        { durationMs: Date.now() - started, newCount, failedCount, deliverNotifications },
        'Store check finished',
      );
    } catch (error) {
      this.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Check failed with a database error',
      );
    } finally {
      this.running = false;
    }
  }

  async getCurrent(forceRefresh = false): Promise<CurrentGames> {
    const now = new Date();
    const allFresh = this.sources.every((source) => {
      const cached = this.cache.get(source.store);
      return cached && now.getTime() - cached.fetchedAt.getTime() < this.cacheTtlMs;
    });
    if (!forceRefresh && allFresh) {
      return {
        giveaways: await this.storedCache(now),
        failedStores: [],
        fromCache: true,
      };
    }
    const outcomes = await Promise.allSettled(this.sources.map((source) => source.fetch(now)));
    const failedStores: Store[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      const source = this.sources[index];
      if (!source) continue;
      if (outcome.status === 'fulfilled') {
        const valid = deduplicateGiveaways(outcome.value.giveaways).filter((item) =>
          isEligibleGiveaway(item, now),
        );
        await this.repository.syncStore(source.store, valid, outcome.value.fetchedAt);
        this.cache.set(source.store, {
          giveaways: valid,
          fetchedAt: outcome.value.fetchedAt,
        });
      } else {
        failedStores.push(source.store);
        this.logger.warn({ store: source.store }, 'Failed to refresh source for /games command');
      }
    }
    return {
      giveaways: await this.storedCache(now),
      failedStores,
      fromCache: false,
    };
  }

  private async storedCache(now: Date): Promise<StoredGiveaway[]> {
    const stored = await Promise.all(
      this.filteredCache(now).map((giveaway) =>
        this.repository.findGiveaway(giveaway.store, giveaway.externalId),
      ),
    );
    return stored.filter((giveaway): giveaway is StoredGiveaway => giveaway !== undefined);
  }

  private filteredCache(now: Date): Giveaway[] {
    return deduplicateGiveaways(
      [...this.cache.values()].flatMap((entry) => entry.giveaways),
    ).filter((item) => isEligibleGiveaway(item, now));
  }

  private async deliver(giveaways: StoredGiveaway[]): Promise<void> {
    if (giveaways.length === 0) return;
    const subscribers = await this.repository.activeSubscribers();
    for (const giveaway of giveaways) {
      for (const subscriber of subscribers) {
        const { chatId, language } = subscriber;
        try {
          if (!(await this.repository.claimDelivery(giveaway.id, chatId))) continue;
          const result = await this.sender.send(chatId, giveaway, language);
          await this.repository.recordDelivery(giveaway.id, chatId, result.success, result.error);
          if (result.blocked) {
            await this.repository.setSubscription(chatId, false);
            this.logger.info({ chatId }, 'Subscription disabled: bot blocked or chat unavailable');
          } else if (!result.success) {
            this.logger.warn(
              { chatId, giveawayId: giveaway.id, error: result.error },
              'Delivery error',
            );
          }
        } catch (error) {
          this.logger.error(
            {
              chatId,
              giveawayId: giveaway.id,
              error: error instanceof Error ? error.message : String(error),
            },
            'Delivery processing failed; continuing with remaining recipients',
          );
        }
        await delay(this.sendDelayMs);
      }
    }
  }
}
