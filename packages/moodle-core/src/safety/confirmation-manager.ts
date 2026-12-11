import crypto from 'node:crypto';
import type {
  ConfirmationActionType,
  LocalDatabase,
  PendingConfirmationRow,
} from '../db/database.js';

export interface PreparedAction<TPayload> {
  confirmationId: string;
  actionType: ConfirmationActionType;
  summary: string;
  expiresAt: string;
  payload: TPayload;
}

export class ConfirmationManager {
  private readonly defaultTtlSeconds: number;

  constructor(
    private readonly db: LocalDatabase,
    defaultTtlSeconds = 600 // 10 minutos
  ) {
    this.defaultTtlSeconds = defaultTtlSeconds;
  }

  public create<TPayload>(
    actionType: ConfirmationActionType,
    summary: string,
    payload: TPayload,
    ttlSeconds = this.defaultTtlSeconds
  ): PreparedAction<TPayload> {
    const id = `conf_${crypto.randomBytes(4).toString('hex')}`;
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;

    this.db.createPendingConfirmation({
      id,
      actionType,
      summary,
      payloadJson: JSON.stringify(payload),
      expiresAt,
    });

    return {
      confirmationId: id,
      actionType,
      summary,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      payload,
    };
  }

  /**
   * Valida y recupera una acción pendiente antes de ejecutarla.
   * No la marca como confirmada aún hasta que la llamada a Moodle sea exitosa (o la marca tras éxito).
   */
  public verifyPending<TPayload>(
    confirmationId: string,
    expectedType: ConfirmationActionType
  ): { row: PendingConfirmationRow; payload: TPayload } {
    const row = this.db.getPendingConfirmation(confirmationId);
    if (!row) {
      throw new Error(`No existe ninguna acción pendiente con el ID "${confirmationId}".`);
    }
    if (row.action_type !== expectedType) {
      throw new Error(
        `El ID "${confirmationId}" corresponde a "${row.action_type}", no a "${expectedType}".`
      );
    }
    if (row.status !== 'pending') {
      throw new Error(`La acción "${confirmationId}" ya fue procesada (estado: ${row.status}).`);
    }
    const now = Math.floor(Date.now() / 1000);
    if (row.expires_at <= now) {
      this.db.updateConfirmationStatus(confirmationId, 'expired');
      throw new Error(
        `La confirmación "${confirmationId}" expiró. Por seguridad, vuelve a preparar la acción.`
      );
    }

    return {
      row,
      payload: JSON.parse(row.payload_json) as TPayload,
    };
  }

  public markConfirmed(confirmationId: string): void {
    this.db.updateConfirmationStatus(confirmationId, 'confirmed');
  }

  public cancel(confirmationId: string): { cancelled: boolean; summary?: string } {
    const row = this.db.getPendingConfirmation(confirmationId);
    if (!row) {
      return { cancelled: false };
    }
    if (row.status !== 'pending') {
      return { cancelled: false, summary: row.summary };
    }
    this.db.updateConfirmationStatus(confirmationId, 'cancelled');
    return { cancelled: true, summary: row.summary };
  }

  public listPending(): PendingConfirmationRow[] {
    return this.db.listActiveConfirmations();
  }
}
