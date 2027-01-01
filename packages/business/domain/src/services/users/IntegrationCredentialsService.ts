import type { NewUserIntegrationCredentials, UserIntegrationCredentials } from '@scani/db/schema';
import { decryptCredentials, encryptCredentials } from '@scani/security';
import { Container, Service } from 'typedi';
import { UserIntegrationCredentialsRepository } from '../../repositories/UserIntegrationCredentialsRepository';
import { BaseService } from '../BaseService';
import { FeedInputFollower } from '../feeds/FeedInputFollower';

export class ExpiredCredentialsError extends Error {
  readonly userId: string;
  readonly institutionId: string;
  readonly expiresAt: Date;

  constructor(userId: string, institutionId: string, expiresAt: Date) {
    super(`Credentials for institution ${institutionId} expired at ${expiresAt.toISOString()}`);
    this.name = 'ExpiredCredentialsError';
    this.userId = userId;
    this.institutionId = institutionId;
    this.expiresAt = expiresAt;
  }
}

/**
 * Service for managing user integration credentials with encryption
 * Handles OAuth tokens, API keys, and other sensitive credentials
 */
// A recorded refusal is about the key that was refused. `syncBlockedUntil` is
// left alone: a provider's lockout window can outlive the key (SC-279).
const NEW_KEY_CLEARS_REFUSAL = {
  syncRefusalKind: null,
  syncLastError: null,
  syncFailureCount: 0,
} as const;

@Service()
export class IntegrationCredentialsService extends BaseService {
  private readonly credentialsRepository = Container.get(UserIntegrationCredentialsRepository);
  private readonly feedInputs = Container.get(FeedInputFollower);

  constructor() {
    super('IntegrationCredentialsService');
  }

  /**
   * Get all credentials for a user
   */
  async getUserCredentials(userId: string): Promise<UserIntegrationCredentials[]> {
    try {
      // Note: Not logging individual credential retrievals to reduce log volume
      return await this.credentialsRepository.findByUser(userId);
    } catch (error) {
      throw this.handleError(error, 'getUserCredentials');
    }
  }

  /**
   * Get credentials for a specific user and institution
   */
  async getCredentials(
    userId: string,
    institutionId: string
  ): Promise<UserIntegrationCredentials | null> {
    try {
      this.logDebug('Getting credentials', { userId, institutionId });
      const credentials = await this.credentialsRepository.findByUserAndInstitution(
        userId,
        institutionId
      );
      return credentials || null;
    } catch (error) {
      throw this.handleError(error, 'getCredentials');
    }
  }

  /**
   * Get decrypted credentials for a specific user and institution.
   * Throws ExpiredCredentialsError when expiresAt is in the past, so callers
   * get a clear signal to trigger a refresh flow instead of a cryptic 401
   * from the upstream provider.
   */
  async getDecryptedCredentials(
    userId: string,
    institutionId: string
  ): Promise<Record<string, unknown> | null> {
    try {
      // Note: Not logging credential decryption to reduce log volume
      const credentials = await this.credentialsRepository.findByUserAndInstitution(
        userId,
        institutionId
      );

      if (!credentials) {
        return null;
      }

      if (credentials.expiresAt && new Date() > new Date(credentials.expiresAt)) {
        throw new ExpiredCredentialsError(userId, institutionId, new Date(credentials.expiresAt));
      }

      // Decrypt the credentials
      const decrypted = decryptCredentials(
        credentials.encryptedCredentials as Record<string, unknown>
      );

      // Update last used timestamp
      await this.credentialsRepository.updateLastUsed(credentials.id);

      return decrypted;
    } catch (error) {
      throw this.handleError(error, 'getDecryptedCredentials');
    }
  }

  /**
   * Store encrypted credentials.
   *
   * `importStatus` defaults to 'pending_enqueue' because the typical caller
   * (exchange credentials router) stores the row *before* enqueuing an
   * exchange-import job, and the reconciler depends on that status to pick
   * up orphaned rows if the enqueue crashes mid-flight. Callers that are
   * NOT about to enqueue an exchange-import job — e.g. wallet-import
   * storing a public-RPC marker — must pass 'enqueued' so the reconciler
   * doesn't sweep the row and re-enqueue it as exchange-import (which
   * would fail its blockchain-type guard every 5 minutes).
   */
  async storeCredentials(
    userId: string,
    institutionId: string,
    credentials: Record<string, unknown>,
    credentialsType: string,
    expiresAt?: Date,
    importStatus: 'pending_enqueue' | 'enqueued' = 'pending_enqueue'
  ): Promise<UserIntegrationCredentials> {
    try {
      this.logDebug('Storing credentials', { userId, institutionId, credentialsType });

      // Encrypt the credentials
      const encrypted = encryptCredentials(credentials);

      // The row whether or not it is active: a disconnect keeps it, inactive,
      // and the key is (user, institution), so a reconnect re-activates it.
      // Reading active rows only made the insert below collide (SC-1534).
      const existing = await this.credentialsRepository.findStoredByUserAndInstitution(
        userId,
        institutionId
      );

      if (existing) {
        // Update existing credentials. Status resets to match `importStatus`
        // so a re-enqueue attempt (default 'pending_enqueue') is visible to
        // the reconciler, while wallet-import's 'enqueued' keeps the row
        // out of the reconciler's sweep.
        const updated = await this.credentialsRepository.update(existing.id, {
          encryptedCredentials: encrypted,
          credentialsType,
          expiresAt,
          lastUsedAt: new Date(),
          isActive: true,
          importStatus,
          importJobId: null,
          importEnqueuedAt: null,
          importLastError: null,
          ...NEW_KEY_CLEARS_REFUSAL,
        });
        this.assertExists(updated, 'Failed to update credentials');
        this.logDebug('Credentials updated successfully', { credentialsId: updated.id });
        await this.feedInputs.follow(userId, { institutionId });
        return updated;
      }

      // Create new credentials with the requested `importStatus`.
      const data: NewUserIntegrationCredentials = {
        userId,
        institutionId,
        encryptedCredentials: encrypted,
        credentialsType,
        expiresAt,
        isActive: true,
        importStatus,
      };

      const created = await this.credentialsRepository.create(data);
      this.assertExists(created, 'Failed to create credentials');

      this.logDebug('Credentials stored successfully', { credentialsId: created.id });
      await this.feedInputs.follow(userId, { institutionId });
      return created;
    } catch (error) {
      throw this.handleError(error, 'storeCredentials');
    }
  }

  /**
   * Promote a row from pending_enqueue → enqueued after BullMQ accepts the job.
   */
  async markImportEnqueued(id: string, jobId: string): Promise<void> {
    try {
      await this.credentialsRepository.markImportEnqueued(id, jobId);
    } catch (error) {
      throw this.handleError(error, 'markImportEnqueued');
    }
  }

  /**
   * Mark a row failed when enqueue throws. The row stays (so the UI can show
   * the error); the reconciler may later reset it to pending_enqueue for retry.
   */
  /**
   * A scheduled sync was refused by the provider (SC-279).
   *
   * Deliberately not `markImportFailed`: that belongs to the import lifecycle
   * and bumps the counter `reconcile-pending-credentials` uses to give up on a
   * credential, so an hourly balance failure writing there would abandon a
   * later import before it had been tried once.
   */
  async recordSyncRefusal(
    id: string,
    errorMessage: string,
    blockedUntil: Date | null,
    kind: string | null
  ): Promise<void> {
    try {
      await this.credentialsRepository.markSyncRefused(id, errorMessage, blockedUntil, kind);
    } catch (error) {
      throw this.handleError(error, 'recordSyncRefusal');
    }
  }

  /** A scheduled sync succeeded — stop the row claiming a refusal. */
  async clearSyncRefusal(
    id: string,
    observed: Pick<UserIntegrationCredentials, 'syncFailureCount' | 'updatedAt'>
  ): Promise<void> {
    try {
      await this.credentialsRepository.clearSyncRefusal(id, undefined, observed);
    } catch (error) {
      throw this.handleError(error, 'clearSyncRefusal');
    }
  }

  async markImportFailed(id: string, errorMessage: string): Promise<void> {
    try {
      await this.credentialsRepository.markImportFailed(id, errorMessage);
    } catch (error) {
      throw this.handleError(error, 'markImportFailed');
    }
  }

  /**
   * Reconciler helper: find rows stuck in pending_enqueue beyond the cutoff.
   * `limit` bounds ONE batch so a misfire that produces thousands of orphans
   * cannot tie up its caller on a single call; the caller drains the rest on
   * later ones. Deliberately says nothing about how often that is — the
   * cadence belongs to the caller's schedule, not to this service (SC-1093).
   */
  async findPendingEnqueueOlderThan(cutoff: Date, limit?: number) {
    try {
      return await this.credentialsRepository.findPendingEnqueueOlderThan(cutoff, undefined, limit);
    } catch (error) {
      throw this.handleError(error, 'findPendingEnqueueOlderThan');
    }
  }

  /**
   * Reset a row to pending_enqueue for a retry attempt (reconciler or admin UI).
   */
  async resetImportToPending(id: string): Promise<void> {
    try {
      await this.credentialsRepository.resetImportToPending(id);
    } catch (error) {
      throw this.handleError(error, 'resetImportToPending');
    }
  }

  /**
   * Update encrypted credentials
   */
  async updateCredentials(
    userId: string,
    institutionId: string,
    credentials: Record<string, unknown>
  ): Promise<UserIntegrationCredentials> {
    try {
      this.logInfo('Updating credentials', { userId, institutionId });

      const existing = await this.credentialsRepository.findByUserAndInstitution(
        userId,
        institutionId
      );
      this.assertExists(existing, 'Credentials not found');

      // Encrypt the new credentials
      const encrypted = encryptCredentials(credentials);

      const updated = await this.credentialsRepository.update(existing.id, {
        encryptedCredentials: encrypted,
        lastUsedAt: new Date(),
        ...NEW_KEY_CLEARS_REFUSAL,
      });
      this.assertExists(updated, 'Failed to update credentials');

      this.logInfo('Credentials updated successfully', { credentialsId: updated.id });
      return updated;
    } catch (error) {
      throw this.handleError(error, 'updateCredentials');
    }
  }

  /**
   * Delete credentials (soft delete)
   */
  async deleteCredentials(userId: string, institutionId: string): Promise<void> {
    try {
      this.logInfo('Deleting credentials', { userId, institutionId });

      const existing = await this.credentialsRepository.findByUserAndInstitution(
        userId,
        institutionId
      );
      this.assertExists(existing, 'Credentials not found');

      await this.credentialsRepository.update(existing.id, { isActive: false });
      await this.feedInputs.follow(userId, { institutionId });

      this.logInfo('Credentials deleted successfully', { credentialsId: existing.id });
    } catch (error) {
      throw this.handleError(error, 'deleteCredentials');
    }
  }

  /**
   * Check if credentials are expired
   */
  async areCredentialsExpired(userId: string, institutionId: string): Promise<boolean> {
    try {
      const credentials = await this.credentialsRepository.findByUserAndInstitution(
        userId,
        institutionId
      );

      if (!credentials?.expiresAt) {
        return false;
      }

      return new Date() > new Date(credentials.expiresAt);
    } catch (error) {
      throw this.handleError(error, 'areCredentialsExpired');
    }
  }

  /**
   * Get all credentials for an institution
   */
  async getInstitutionCredentials(institutionId: string): Promise<UserIntegrationCredentials[]> {
    try {
      this.logInfo('Getting institution credentials', { institutionId });
      return await this.credentialsRepository.findByInstitution(institutionId);
    } catch (error) {
      throw this.handleError(error, 'getInstitutionCredentials');
    }
  }

  /**
   * Get credentials by type
   */
  async getCredentialsByType(
    userId: string,
    credentialsType: string
  ): Promise<UserIntegrationCredentials[]> {
    try {
      this.logInfo('Getting credentials by type', { userId, credentialsType });
      return await this.credentialsRepository.findByType(userId, credentialsType);
    } catch (error) {
      throw this.handleError(error, 'getCredentialsByType');
    }
  }
}
